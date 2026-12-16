-- Invite-only device access. Recipients use the publishable key and a device-local capability, not Supabase Auth.
-- The capability cannot list receivers, choose a role, or read offers. Only the receiver owner reads its mailbox.
alter table public.remote_invites add column invite_only boolean not null default false;
grant insert (invite_only) on public.remote_invites to authenticated;

-- Keep legacy account invites working. An invite-only key must never acquire a parallel account membership.
alter function public.remote_redeem_invite(text, text, text) rename to remote_redeem_account_invite;
revoke all on function public.remote_redeem_account_invite(text, text, text) from public, anon, authenticated;
create function public.remote_redeem_invite(invite_token text, device_key text, device_proof text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  -- An invite-only key never creates an account membership; it is redeemed with remote_claim_invite instead.
  if invite_token is not null and exists (select 1 from public.remote_invites where invite_only
      and token_hash = sha256(convert_to(invite_token, 'UTF8'))) then
    raise exception 'Invalid invite' using errcode = '22023';
  end if;
  return public.remote_redeem_account_invite(invite_token, device_key, device_proof);
end;
$$;
revoke all on function public.remote_redeem_invite(text, text, text) from public, anon, authenticated;
grant execute on function public.remote_redeem_invite(text, text, text) to authenticated;

create table public.remote_invite_grants (
  id uuid primary key default gen_random_uuid(),
  invite_id uuid not null references public.remote_invites(id) on delete cascade,
  server_id uuid not null references public.remote_servers(id) on delete cascade,
  role_id text not null,
  device_key text not null check (device_key ~ '^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$'),
  credential_hash bytea not null unique check (octet_length(credential_hash) = 32),
  joined_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  offer_id text unique,
  offer_text text,
  offer_until timestamptz,
  offer_claimed boolean not null default false,
  answer_text text,
  unique (server_id, device_key),
  foreign key (server_id, role_id) references public.remote_roles(server_id, id)
);
create index remote_invite_grants_by_server on public.remote_invite_grants (server_id);
alter table public.remote_invite_grants enable row level security;
revoke all on public.remote_invite_grants from public, anon, authenticated;
grant select (id, server_id, role_id, device_key, joined_at, expires_at, revoked_at) on public.remote_invite_grants to authenticated;
create policy invite_grants_owner on public.remote_invite_grants for select to authenticated
  using (public.remote_owns(server_id));

create function public.remote_claim_invite(invite_token text, expected_host_key text, client_key text, credential text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  token_digest bytea;
  credential_digest bytea;
  inv public.remote_invites;
  srv public.remote_servers;
  access public.remote_invite_grants;
begin
  if invite_token is null or invite_token !~ '^[A-Za-z0-9_-]{22,64}$'
     or expected_host_key is null or expected_host_key !~ '^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$'
     or client_key is null or client_key !~ '^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$'
     or credential is null or credential !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'Invalid or unavailable invite' using errcode = '22023';
  end if;
  token_digest := sha256(convert_to(invite_token, 'UTF8'));
  credential_digest := sha256(convert_to(credential, 'UTF8'));
  -- Serialize admission for a receiver as well as spending this invite. Lock the server first (same order as a cascaded delete).
  select s.* into srv from public.remote_servers s join public.remote_invites i on i.server_id = s.id
    where i.token_hash = token_digest and i.invite_only and s.host_key = expected_host_key for no key update of s;
  -- Account invites (invite_only = false) must keep requiring a signed-in redemption, so they never match here.
  select * into inv from public.remote_invites where token_hash = token_digest and server_id = srv.id and invite_only for update;
  if inv.id is null then
    raise exception 'Invalid or unavailable invite' using errcode = '22023';
  end if;
  select * into access from public.remote_invite_grants where server_id = srv.id and device_key = client_key;
  if access.id is not null then
    -- Retrying a request after a lost response is safe; a different credential cannot take over that device or spend another use.
    if access.invite_id <> inv.id or access.credential_hash <> credential_digest or access.revoked_at is not null
       or access.expires_at <= clock_timestamp() then
      raise exception 'Invalid or unavailable invite' using errcode = '22023';
    end if;
  else
    if inv.expires_at <= clock_timestamp() or inv.use_count >= inv.max_uses
       or exists (select 1 from public.remote_invite_grants where credential_hash = credential_digest) then
      raise exception 'Invalid or unavailable invite' using errcode = '22023';
    end if;
    if (select count(*) from public.remote_invite_grants where server_id = srv.id and revoked_at is null
        and (expires_at is null or expires_at > clock_timestamp())) >= 50 then
      raise exception 'Receiver has reached its invite device limit' using errcode = '54000';
    end if;
    insert into public.remote_invite_grants (invite_id, server_id, role_id, device_key, credential_hash, expires_at)
      values (inv.id, srv.id, inv.role_id, client_key, credential_digest,
        case when inv.guest then clock_timestamp() + make_interval(secs => inv.guest_seconds) end)
      returning * into access;
    update public.remote_invites set use_count = use_count + 1 where id = inv.id;
  end if;
  return jsonb_build_object('server_id', srv.id, 'name', srv.name, 'host_key', srv.host_key,
    'role_id', access.role_id, 'expires_at', access.expires_at);
end;
$$;

-- A device may have only one unanswered attempt at a time. Descriptions are bounded and only usable for 40 seconds.
create function public.remote_send_invite_offer(credential text, request_id text, description text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if credential is null or credential !~ '^[A-Za-z0-9_-]{43}$'
     or request_id is null or request_id !~ '^[A-Za-z0-9_-]{22}$'
     or description is null or char_length(description) not between 1 and 32768 then
    raise exception 'Invalid receiver connection request' using errcode = '22023';
  end if;
  update public.remote_invite_grants
    set offer_id = request_id, offer_text = description, offer_until = clock_timestamp() + interval '40 seconds',
        offer_claimed = false, answer_text = null
    where credential_hash = sha256(convert_to(credential, 'UTF8')) and revoked_at is null
      and (expires_at is null or expires_at > clock_timestamp())
      and (offer_until is null or offer_until <= clock_timestamp()) and offer_id is distinct from request_id;
  if not found then
    raise exception 'Invite access expired, was revoked, or already has a connection request in progress' using errcode = '22023';
  end if;
end;
$$;

create function public.remote_take_invite_offers(receiver uuid)
returns table (request_id text, grant_id uuid, device_key text, description text)
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then
    raise exception 'Not the receiver owner' using errcode = '42501';
  end if;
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

create function public.remote_send_invite_answer(receiver uuid, request_id text, description text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then
    raise exception 'Not the receiver owner' using errcode = '42501';
  end if;
  if description is null or char_length(description) not between 1 and 32768 then
    raise exception 'Invalid receiver answer' using errcode = '22023';
  end if;
  update public.remote_invite_grants set answer_text = description
    where server_id = receiver and offer_id = request_id and offer_claimed and answer_text is null
      and revoked_at is null and offer_until > clock_timestamp() and (expires_at is null or expires_at > clock_timestamp());
end;
$$;

create function public.remote_take_invite_answer(credential text, request_id text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  answer text;
  found_id uuid;
begin
  if credential is null or credential !~ '^[A-Za-z0-9_-]{43}$' then return null; end if;
  select id, answer_text into found_id, answer from public.remote_invite_grants
    where credential_hash = sha256(convert_to(credential, 'UTF8')) and offer_id = request_id
      and revoked_at is null and offer_until > clock_timestamp() and (expires_at is null or expires_at > clock_timestamp()) for update;
  if answer is not null then
    -- The answer is handed out once, and only to the credential that made the request.
    update public.remote_invite_grants set offer_until = null, answer_text = null where id = found_id;
  end if;
  return answer;
end;
$$;

create function public.remote_revoke_invite_device(receiver uuid, grant_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then
    raise exception 'Not the receiver owner' using errcode = '42501';
  end if;
  -- Keep a tombstone while the invite exists: the same device cannot replay it, even with unused slots.
  update public.remote_invite_grants set revoked_at = clock_timestamp(), offer_id = null, offer_text = null,
    offer_until = null, answer_text = null where server_id = receiver and id = grant_id and revoked_at is null;
end;
$$;

revoke all on function public.remote_claim_invite(text, text, text, text), public.remote_send_invite_offer(text, text, text),
  public.remote_take_invite_answer(text, text), public.remote_take_invite_offers(uuid),
  public.remote_send_invite_answer(uuid, text, text), public.remote_revoke_invite_device(uuid, uuid) from public, anon, authenticated;
grant execute on function public.remote_claim_invite(text, text, text, text), public.remote_send_invite_offer(text, text, text),
  public.remote_take_invite_answer(text, text) to anon;
grant execute on function public.remote_take_invite_offers(uuid), public.remote_send_invite_answer(uuid, text, text),
  public.remote_revoke_invite_device(uuid, uuid) to authenticated;
