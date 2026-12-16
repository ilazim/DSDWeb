-- Device-owned internet sharing. Existing account receivers, policies and guest credentials stay valid.
alter table public.remote_servers alter column owner_id drop not null;

create table public.remote_host_credentials (
  server_id uuid primary key references public.remote_servers(id) on delete cascade,
  owner_hash bytea not null unique check (octet_length(owner_hash) = 32),
  online_until timestamptz
);
alter table public.remote_host_credentials enable row level security;
revoke all on public.remote_host_credentials from public, anon, authenticated;

-- The only public RPC that can allocate a receiver, with budgets independent of any client-supplied headers.
create table public.remote_host_registration_budget (
  singleton boolean primary key default true check (singleton),
  hour bigint not null,
  registrations integer not null
);
alter table public.remote_host_registration_budget enable row level security;
revoke all on public.remote_host_registration_budget from public, anon, authenticated;

create function public.remote_host_digest(owner_credential text) returns bytea
language sql immutable strict set search_path = '' as $$
  select case when owner_credential ~ '^[A-Za-z0-9_-]{43}$'
    then sha256(convert_to('dsdweb/remote/host/v1:' || owner_credential, 'UTF8')) end
$$;

create function public.remote_host_receiver(owner_credential text, public_key text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', s.id, 'name', s.name, 'host_key', s.host_key)
  from public.remote_host_credentials c join public.remote_servers s on s.id = c.server_id
  where c.owner_hash = public.remote_host_digest(owner_credential) and s.host_key = public_key
$$;

create function public.remote_host_register(owner_credential text, public_key text, receiver_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  digest bytea := public.remote_host_digest(owner_credential);
  bucket bigint := floor(extract(epoch from clock_timestamp()) / 3600);
  found_receiver jsonb;
  receiver uuid;
begin
  if digest is null or public_key is null or public_key !~ '^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$'
    or receiver_name is null or char_length(btrim(receiver_name)) not between 1 and 64 or receiver_name ~ '[[:cntrl:]]' then
    raise exception 'Invalid receiver registration' using errcode = '22023';
  end if;
  found_receiver := public.remote_host_receiver(owner_credential, public_key);
  if found_receiver is not null then return found_receiver; end if;

  -- Serialize registration and retries; the public key alone is deliberately not a unique identifier or a claim.
  insert into public.remote_host_registration_budget (hour, registrations) values (bucket, 0) on conflict do nothing;
  perform 1 from public.remote_host_registration_budget for update;
  bucket := floor(extract(epoch from clock_timestamp()) / 3600);
  found_receiver := public.remote_host_receiver(owner_credential, public_key);
  if found_receiver is not null then return found_receiver; end if;
  if exists (select 1 from public.remote_host_credentials where owner_hash = digest) then
    raise exception 'Invalid receiver registration' using errcode = '22023';
  end if;
  if (select count(*) from public.remote_servers where owner_id is null) >= 5000 then
    raise exception 'Hosted receiver registration is at capacity' using errcode = '54000';
  end if;
  update public.remote_host_registration_budget set hour = bucket,
      registrations = case when hour = bucket then registrations + 1 else 1 end
    where hour <> bucket or registrations < 120;
  if not found then raise exception 'Too many receiver registrations. Try again later.' using errcode = '54000'; end if;

  insert into public.remote_servers (owner_id, name, host_key) values (null, btrim(receiver_name), public_key)
    returning id into receiver;
  insert into public.remote_host_credentials (server_id, owner_hash) values (receiver, digest);
  return public.remote_host_receiver(owner_credential, public_key);
end;
$$;

-- Optional bridge for legacy receivers. Only their current account owner may authorize a browser, once.
-- Keep the legacy owner, receiver ID, public key, invites, memberships and private Realtime authorization.
create function public.remote_host_enable_local(receiver uuid, owner_credential text, public_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  digest bytea := public.remote_host_digest(owner_credential);
  result jsonb;
begin
  if digest is null or not public.remote_owns(receiver) then
    raise exception 'Not the receiver owner' using errcode = '42501';
  end if;
  perform 1 from public.remote_servers where id = receiver and host_key = public_key for no key update;
  if not found then raise exception 'Not the receiver owner' using errcode = '42501'; end if;
  insert into public.remote_host_credentials (server_id, owner_hash) values (receiver, digest) on conflict do nothing;
  result := public.remote_host_receiver(owner_credential, public_key);
  if result is null or (result ->> 'id')::uuid <> receiver then
    raise exception 'This browser or receiver already has a different registration' using errcode = '22023';
  end if;
  return result;
end;
$$;

create function public.remote_host_authorize(receiver uuid, owner_credential text) returns void
language plpgsql stable set search_path = '' as $$
begin
  if not exists (select 1 from public.remote_host_credentials where server_id = receiver
      and owner_hash = public.remote_host_digest(owner_credential)) then
    raise exception 'Not the receiver owner' using errcode = '42501';
  end if;
end;
$$;

create function public.remote_host_state(receiver uuid, owner_credential text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  return jsonb_build_object('serverId', receiver,
    'members', coalesce((select jsonb_agg(to_jsonb(m) - 'server_id' order by m.joined_at)
      from public.remote_members m where m.server_id = receiver), '[]'::jsonb),
    'devices', coalesce((select jsonb_agg(jsonb_build_object('user_id', d.user_id, 'device_key', d.device_key,
      'proof', d.proof, 'claim', d.claim)) from public.remote_devices d where d.server_id = receiver), '[]'::jsonb),
    'roles', coalesce((select jsonb_agg(to_jsonb(r) - 'server_id' order by r.id)
      from public.remote_roles r where r.server_id = receiver), '[]'::jsonb),
    'invites', coalesce((select jsonb_agg(to_jsonb(i) - 'token_hash' - 'server_id' - 'created_at' - 'invite_only' order by i.created_at desc)
      from public.remote_invites i where i.server_id = receiver), '[]'::jsonb),
    'grants', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'device_key', g.device_key, 'role_id', g.role_id,
      'expires_at', g.expires_at) order by g.joined_at) from public.remote_invite_grants g where g.server_id = receiver
      and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())), '[]'::jsonb));
end;
$$;

-- Keep revoked/expired rows to prevent replay while their invite exists, but bound storage for new receivers.
-- remote_claim_invite already locks the server row before inserting an invite device.
create function public.remote_host_limit_grants() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.remote_servers where id = new.server_id and owner_id is null)
    and (select count(*) from public.remote_invite_grants where server_id = new.server_id) >= 250 then
    raise exception 'Receiver has reached its stored invite device limit. Ask the owner to revoke an old invite.' using errcode = '54000';
  end if;
  return new;
end;
$$;
create trigger remote_host_limit_grants before insert on public.remote_invite_grants
  for each row execute function public.remote_host_limit_grants();

create function public.remote_host_create_invite(receiver uuid, owner_credential text, role_id text, invite_hash bytea,
  valid_hours integer, allowed_uses integer, guest_seconds integer) returns void
language plpgsql security definer set search_path = '' as $$
declare
  created timestamptz := clock_timestamp();
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  if valid_hours is null or valid_hours not between 1 and 720 then
    raise exception 'Invite validity must be between 1 and 720 hours' using errcode = '22023';
  end if;
  perform 1 from public.remote_servers where id = receiver for no key update;
  if (select count(*) from public.remote_invites where server_id = receiver) >= 50 then
    raise exception 'Receiver has reached its invite limit. Revoke an old invite first.' using errcode = '54000';
  end if;
  insert into public.remote_invites (server_id, role_id, token_hash, created_at, expires_at, max_uses, guest, guest_seconds, invite_only)
    values (receiver, role_id, invite_hash, created, created + make_interval(hours => valid_hours),
      allowed_uses, guest_seconds is not null, guest_seconds, true);
end;
$$;

create function public.remote_host_delete_invite(receiver uuid, owner_credential text, invite uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  delete from public.remote_invites where server_id = receiver and id = invite;
end;
$$;

-- The count is a legacy RLS helper, not a public way for signed-in strangers to inspect a receiver ID.
create or replace function public.remote_role_count(server uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.remote_roles where server_id = server and public.remote_owns(server)
$$;

create function public.remote_host_save_role(receiver uuid, owner_credential text, role jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.remote_roles;
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  if role is null or octet_length(role::text) > 20000 then
    raise exception 'Invalid receiver role' using errcode = '22023';
  end if;
  r := jsonb_populate_record(null::public.remote_roles, role);
  if r.id in ('owner', 'operator', 'listener', 'monitor', 'feed') then
    raise exception 'Built-in roles cannot be changed' using errcode = '22023';
  end if;
  perform 1 from public.remote_servers where id = receiver for no key update;
  if not exists (select 1 from public.remote_roles where server_id = receiver and id = r.id)
    and (select count(*) from public.remote_roles where server_id = receiver) >= 25 then
    raise exception 'Receiver has reached its custom role limit' using errcode = '54000';
  end if;
  insert into public.remote_roles (server_id, id, name, permissions, talkgroups, muted_talkgroups, delay_seconds, receivers)
    values (receiver, r.id, r.name, r.permissions, r.talkgroups, r.muted_talkgroups, r.delay_seconds, r.receivers)
    on conflict (server_id, id) do update set name = excluded.name, permissions = excluded.permissions,
      talkgroups = excluded.talkgroups, muted_talkgroups = excluded.muted_talkgroups, delay_seconds = excluded.delay_seconds,
      receivers = excluded.receivers;
end;
$$;

create function public.remote_host_delete_role(receiver uuid, owner_credential text, role text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  if role in ('owner', 'operator', 'listener', 'monitor', 'feed') then
    raise exception 'Built-in roles cannot be deleted' using errcode = '22023';
  end if;
  perform 1 from public.remote_servers where id = receiver for no key update;
  if exists (select 1 from public.remote_invites where server_id = receiver and role_id = role) then
    raise exception 'The role is still used by an invite' using errcode = '23503';
  end if;
  delete from public.remote_roles where server_id = receiver and id = role;
end;
$$;

-- Deleting a device-owned receiver is explicit and scoped. A delegated legacy receiver remains account-owned.
create function public.remote_host_remove(receiver uuid, owner_credential text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  delete from public.remote_servers where id = receiver and owner_id is null;
  return found;
end;
$$;

-- Only delegated legacy receivers have account members. A null role removes the membership, as in the old directory.
create function public.remote_host_set_member(receiver uuid, owner_credential text, member uuid, role text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  if role is null then
    delete from public.remote_members where server_id = receiver and user_id = member;
  else
    update public.remote_members set role_id = role where server_id = receiver and user_id = member;
  end if;
end;
$$;

-- Share the mailbox implementation between old account clients and device owners, with separate entry points.
-- The implementation functions have no API grants and execute only inside checked SECURITY DEFINER wrappers.
create function public.remote_mailbox_offers(receiver uuid)
returns table (request_id text, grant_id uuid, device_key text, description text)
language plpgsql set search_path = '' as $$
begin
  update public.remote_invite_grants set offer_text = null, offer_until = null, answer_text = null
    where server_id = receiver and offer_until <= clock_timestamp();
  return query with waiting as (
    select g.id, g.offer_text from public.remote_invite_grants g where g.server_id = receiver and g.offer_until > clock_timestamp()
      and not g.offer_claimed and g.revoked_at is null and (g.expires_at is null or g.expires_at > clock_timestamp())
      order by g.offer_until limit 4 for update skip locked
  ), claimed as (
    update public.remote_invite_grants g set offer_claimed = true, offer_text = null
      from waiting w where g.id = w.id returning g.offer_id, g.id, g.device_key, w.offer_text
  ) select * from claimed;
end;
$$;

create function public.remote_mailbox_answer(receiver uuid, request_id text, description text) returns void
language plpgsql set search_path = '' as $$
begin
  if description is null or char_length(description) not between 1 and 32768 then
    raise exception 'Invalid receiver answer' using errcode = '22023';
  end if;
  update public.remote_invite_grants set answer_text = description
    where server_id = receiver and offer_id = request_id and offer_claimed and answer_text is null
      and revoked_at is null and offer_until > clock_timestamp() and (expires_at is null or expires_at > clock_timestamp());
end;
$$;

create function public.remote_mailbox_revoke(receiver uuid, grant_id uuid) returns void
language sql set search_path = '' as $$
  update public.remote_invite_grants set revoked_at = clock_timestamp(), offer_id = null, offer_text = null,
    offer_until = null, answer_text = null where server_id = receiver and id = grant_id and revoked_at is null
$$;

create or replace function public.remote_take_invite_offers(receiver uuid)
returns table (request_id text, grant_id uuid, device_key text, description text)
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then raise exception 'Not the receiver owner' using errcode = '42501'; end if;
  return query select * from public.remote_mailbox_offers(receiver);
end;
$$;

create or replace function public.remote_send_invite_answer(receiver uuid, request_id text, description text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then raise exception 'Not the receiver owner' using errcode = '42501'; end if;
  perform public.remote_mailbox_answer(receiver, request_id, description);
end;
$$;

create or replace function public.remote_revoke_invite_device(receiver uuid, grant_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then raise exception 'Not the receiver owner' using errcode = '42501'; end if;
  perform public.remote_mailbox_revoke(receiver, grant_id);
end;
$$;

create function public.remote_host_take_offers(receiver uuid, owner_credential text)
returns table (request_id text, grant_id uuid, device_key text, description text)
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  -- Polling is already required for signaling. Coalesce the heartbeat to at most one write per 15 seconds.
  update public.remote_host_credentials set online_until = clock_timestamp() + interval '45 seconds'
    where server_id = receiver and (online_until is null or online_until <= clock_timestamp() + interval '30 seconds');
  return query select * from public.remote_mailbox_offers(receiver);
end;
$$;

create function public.remote_host_send_answer(receiver uuid, owner_credential text, request_id text, description text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  perform public.remote_mailbox_answer(receiver, request_id, description);
end;
$$;

create function public.remote_host_revoke_device(receiver uuid, owner_credential text, grant_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  perform public.remote_mailbox_revoke(receiver, grant_id);
end;
$$;

create function public.remote_invite_presence(credential text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(c.online_until > now(), false) from public.remote_invite_grants g
    join public.remote_host_credentials c on c.server_id = g.server_id
  where credential ~ '^[A-Za-z0-9_-]{43}$' and g.credential_hash = sha256(convert_to(credential, 'UTF8'))
    and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())
$$;

revoke all on function public.remote_host_digest(text), public.remote_host_authorize(uuid, text),
  public.remote_host_limit_grants(),
  public.remote_mailbox_offers(uuid), public.remote_mailbox_answer(uuid, text, text), public.remote_mailbox_revoke(uuid, uuid),
  public.remote_host_receiver(text, text), public.remote_host_register(text, text, text), public.remote_host_enable_local(uuid, text, text),
  public.remote_host_state(uuid, text), public.remote_host_create_invite(uuid, text, text, bytea, integer, integer, integer),
  public.remote_host_delete_invite(uuid, text, uuid), public.remote_host_save_role(uuid, text, jsonb), public.remote_host_delete_role(uuid, text, text),
  public.remote_host_set_member(uuid, text, uuid, text), public.remote_host_take_offers(uuid, text),
  public.remote_host_send_answer(uuid, text, text, text), public.remote_host_revoke_device(uuid, text, uuid),
  public.remote_host_remove(uuid, text), public.remote_invite_presence(text) from public, anon, authenticated;

grant execute on function public.remote_host_enable_local(uuid, text, text) to authenticated;
grant execute on function public.remote_host_receiver(text, text), public.remote_host_register(text, text, text),
  public.remote_host_state(uuid, text), public.remote_host_create_invite(uuid, text, text, bytea, integer, integer, integer),
  public.remote_host_delete_invite(uuid, text, uuid), public.remote_host_save_role(uuid, text, jsonb), public.remote_host_delete_role(uuid, text, text),
  public.remote_host_set_member(uuid, text, uuid, text), public.remote_host_take_offers(uuid, text),
  public.remote_host_send_answer(uuid, text, text, text), public.remote_host_revoke_device(uuid, text, uuid),
  public.remote_host_remove(uuid, text), public.remote_invite_presence(text) to anon;
