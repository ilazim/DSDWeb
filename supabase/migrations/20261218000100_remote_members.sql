-- Remote access, membership and roles (phase 9) and the follow-ups of issue #54:
--  * signaling topics are per member ('remote:<server>:<user>'), so members cannot read each other's offers;
--  * device keys carry a proof of possession (a signature the host verifies; Postgres cannot check P-256), and a key
--    can be claimed by several accounts, only one of which holds a valid proof;
--  * the built-in roles are read-only and a server has a bounded number of custom roles with a short listener delay.
-- Migration 20261217000100 is not edited; everything here replaces or extends it.

-- Devices -----------------------------------------------------------------------------------------------------
create table public.remote_devices (
  server_id uuid not null,
  user_id uuid not null,
  device_key text not null check (device_key ~ '^[A-Za-z0-9_-]{87}$'),
  -- Signature by the device key (IEEE P1363, base64url). Verified by the host, never by the database. Null for keys
  -- registered before proofs existed: the host does not accept them, the member registers the device again.
  proof text check (proof is null or proof ~ '^[A-Za-z0-9_-]{86}$'),
  -- Hex SHA-256 of the invite token the proof was made for, computed here; null when added by an existing member.
  claim text check (claim is null or claim ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (server_id, user_id, device_key),
  foreign key (server_id, user_id) references public.remote_members(server_id, user_id) on delete cascade
);
create index remote_devices_by_key on public.remote_devices (server_id, device_key);

insert into public.remote_devices (server_id, user_id, device_key)
  select server_id, user_id, unnest(device_keys) from public.remote_members;

drop function public.remote_redeem_invite(text, text);
drop function public.remote_register_device(uuid, text);
alter table public.remote_members drop column device_keys;

alter table public.remote_devices enable row level security;
revoke all on public.remote_devices from public, anon, authenticated;
grant select, delete on public.remote_devices to authenticated;
-- The owner's host reads every device of the server; a member reads and removes their own.
create policy devices_read on public.remote_devices for select to authenticated
  using (public.remote_owns(server_id) or (user_id = (select auth.uid()) and public.remote_is_member(server_id)));
create policy devices_delete on public.remote_devices for delete to authenticated
  using (public.remote_owns(server_id) or user_id = (select auth.uid()));

-- Adds or refreshes a device of a membership and keeps the newest five. Called only by the two functions below.
create function public.remote_add_device(server uuid, member uuid, device text, device_proof text, device_claim text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.remote_devices (server_id, user_id, device_key, proof, claim)
    values (server, member, device, device_proof, device_claim)
    on conflict (server_id, user_id, device_key)
    do update set proof = excluded.proof, claim = excluded.claim, created_at = clock_timestamp();
  delete from public.remote_devices
    where server_id = server and user_id = member and device_key in (
      select device_key from public.remote_devices where server_id = server and user_id = member
      order by created_at desc offset 5);
end;
$$;

-- Joins the caller to the server the token belongs to, and records the device key with its proof. The key is not
-- exclusive: another account may claim the same public key, but the host accepts only a valid proof made for that account.
create function public.remote_redeem_invite(invite_token text, device_key text, device_proof text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  inv public.remote_invites;
  srv public.remote_servers;
  mine public.remote_members;
  expiry timestamptz;
  claim text;
begin
  if me is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if invite_token is null or invite_token !~ '^[A-Za-z0-9_-]{22,64}$'
     or device_key is null or device_key !~ '^[A-Za-z0-9_-]{87}$'
     or device_proof is null or device_proof !~ '^[A-Za-z0-9_-]{86}$' then
    raise exception 'Invalid invite' using errcode = '22023';
  end if;
  claim := encode(sha256(convert_to(invite_token, 'UTF8')), 'hex');
  select * into inv from public.remote_invites
    where token_hash = sha256(convert_to(invite_token, 'UTF8')) for update;
  if inv.id is null or inv.expires_at <= now() or inv.use_count >= inv.max_uses then
    raise exception 'Invalid invite' using errcode = '22023';
  end if;
  select * into srv from public.remote_servers where id = inv.server_id;
  if srv.owner_id = me then
    raise exception 'Invalid invite' using errcode = '22023';
  end if;
  select * into mine from public.remote_members where server_id = srv.id and user_id = me for update;

  if mine.user_id is not null and (mine.expires_at is null or mine.expires_at > now()) then
    perform public.remote_add_device(srv.id, me, device_key, device_proof, claim);
    return jsonb_build_object('server_id', srv.id, 'name', srv.name, 'host_key', srv.host_key,
      'role_id', mine.role_id, 'expires_at', mine.expires_at);
  end if;

  if (select count(*) from public.remote_members where server_id = srv.id) >= 50 then
    raise exception 'Server is full' using errcode = '54000';
  end if;
  expiry := case when inv.guest then now() + make_interval(secs => inv.guest_seconds) end;
  -- A lapsed guest row is replaced, with none of its old devices.
  delete from public.remote_devices where server_id = srv.id and user_id = me;
  insert into public.remote_members (server_id, user_id, role_id, expires_at)
    values (srv.id, me, inv.role_id, expiry)
    on conflict (server_id, user_id) do update
      set role_id = excluded.role_id, joined_at = now(), expires_at = excluded.expires_at;
  perform public.remote_add_device(srv.id, me, device_key, device_proof, claim);
  update public.remote_invites set use_count = use_count + 1 where id = inv.id;
  return jsonb_build_object('server_id', srv.id, 'name', srv.name, 'host_key', srv.host_key,
    'role_id', inv.role_id, 'expires_at', expiry);
end;
$$;

-- Registers another device for the caller's own membership, with the proof signed for this server.
create function public.remote_register_device(server uuid, device_key text, device_proof text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  mine public.remote_members;
begin
  if me is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if device_key is null or device_key !~ '^[A-Za-z0-9_-]{87}$'
     or device_proof is null or device_proof !~ '^[A-Za-z0-9_-]{86}$' then
    raise exception 'Invalid device key' using errcode = '22023';
  end if;
  select * into mine from public.remote_members
    where server_id = server and user_id = me and (expires_at is null or expires_at > now()) for update;
  if mine.user_id is null then
    raise exception 'Not a member' using errcode = '42501';
  end if;
  perform public.remote_add_device(server, me, device_key, device_proof, null);
end;
$$;

revoke all on function public.remote_add_device(uuid, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.remote_redeem_invite(text, text, text), public.remote_register_device(uuid, text, text) from public, anon;
grant execute on function public.remote_redeem_invite(text, text, text), public.remote_register_device(uuid, text, text) to authenticated;

-- Roles -------------------------------------------------------------------------------------------------------
-- The built-in roles live in the app and the host ignores their rows; the rows only keep member role ids valid.
-- Custom roles: at most 25 per server, a listener delay of at most two minutes.
alter table public.remote_roles add column muted_talkgroups integer[] check (cardinality(muted_talkgroups) <= 1024);
alter table public.remote_roles add constraint remote_roles_delay check (delay_seconds is null or delay_seconds <= 120);

create function public.remote_role_count(server uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.remote_roles where server_id = server
$$;
revoke all on function public.remote_role_count(uuid) from public, anon;
grant execute on function public.remote_role_count(uuid) to authenticated;

create policy roles_builtin_insert on public.remote_roles as restrictive for insert to authenticated
  with check (id not in ('owner', 'operator', 'listener', 'monitor', 'feed'));
create policy roles_builtin_update on public.remote_roles as restrictive for update to authenticated
  using (id not in ('owner', 'operator', 'listener', 'monitor', 'feed'))
  with check (id not in ('owner', 'operator', 'listener', 'monitor', 'feed'));
create policy roles_builtin_delete on public.remote_roles as restrictive for delete to authenticated
  using (id not in ('owner', 'operator', 'listener', 'monitor', 'feed'));
create policy roles_limit on public.remote_roles as restrictive for insert to authenticated
  with check (public.remote_role_count(server_id) < 25);

-- Signaling topics ----------------------------------------------------------------------------------------------
-- A topic is 'remote:<server uuid>:<user uuid>': the channel between the server's host and one member. The owner may join
-- every such topic of their server; a member only the topic with their own id, while the membership is in force. The shared
-- 'remote:<server>' topic of the first migration is no longer allowed to anyone.
create or replace function public.remote_topic_server(topic text) returns uuid
language sql immutable set search_path = '' as $$
  select case when topic ~ '^remote:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then substr(topic, 8, 36)::uuid end
$$;

create function public.remote_topic_user(topic text) returns uuid
language sql immutable set search_path = '' as $$
  select case when public.remote_topic_server(topic) is not null then substr(topic, 45)::uuid end
$$;

create or replace function public.remote_topic_allowed(topic text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(
    public.remote_owns(public.remote_topic_server(topic))
    or (public.remote_topic_user(topic) = auth.uid() and public.remote_is_member(public.remote_topic_server(topic))),
    false)
$$;

revoke all on function public.remote_topic_user(text) from public, anon;
grant execute on function public.remote_topic_user(text) to authenticated;
