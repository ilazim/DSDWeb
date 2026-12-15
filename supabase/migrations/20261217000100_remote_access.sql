-- Remote access, internet mode: servers, roles, members and invites, plus Realtime authorization
-- for the signaling channel. Plain PostgreSQL, row-level security and RPC; the only Supabase
-- parts are auth.uid() and (when the realtime schema exists) the policies on realtime.messages.

create table public.remote_servers (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 64 and name !~ '[[:cntrl:]]'),
  host_key text not null check (host_key ~ '^[A-Za-z0-9_-]{87}$'),
  created_at timestamptz not null default now(),
  unique (owner_id, host_key)
);

create table public.remote_roles (
  server_id uuid not null references public.remote_servers(id) on delete cascade,
  id text not null check (id ~ '^[a-z][a-z0-9_-]{0,31}$'),
  name text not null check (char_length(name) between 1 and 64 and name !~ '[[:cntrl:]]'),
  permissions text[] not null check (cardinality(permissions) <= 13 and permissions <@ array[
    'live.view', 'live.spectrum', 'audio.listen', 'audio.talkgroups', 'audio.decrypted', 'audio.record',
    'history.events', 'history.recordings', 'control.tune', 'control.trunking', 'control.lists',
    'control.session', 'members.manage']),
  talkgroups integer[] check (cardinality(talkgroups) <= 1024),
  delay_seconds integer check (delay_seconds between 0 and 3600),
  primary key (server_id, id)
);

create table public.remote_members (
  server_id uuid not null references public.remote_servers(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role_id text not null,
  device_keys text[] not null default '{}' check (cardinality(device_keys) between 1 and 5),
  joined_at timestamptz not null default now(),
  -- Set for guests: the membership counts as gone after this time.
  expires_at timestamptz,
  primary key (server_id, user_id),
  foreign key (server_id, role_id) references public.remote_roles(server_id, id)
);

-- Only the SHA-256 of the token is stored; the token itself exists in the invite link and nowhere else.
create table public.remote_invites (
  id uuid primary key default gen_random_uuid(),
  server_id uuid not null references public.remote_servers(id) on delete cascade,
  role_id text not null,
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  max_uses integer not null default 1 check (max_uses between 1 and 100),
  use_count integer not null default 0 check (use_count between 0 and max_uses),
  guest boolean not null default false,
  guest_seconds integer check (guest_seconds between 60 and 2592000),
  check (guest = (guest_seconds is not null)),
  check (expires_at <= created_at + interval '30 days'),
  foreign key (server_id, role_id) references public.remote_roles(server_id, id) on delete cascade
);
create index remote_invites_by_server on public.remote_invites (server_id);
create index remote_members_by_user on public.remote_members (user_id);

-- The built-in roles, as in packages/remote/src/permissions.ts (a test keeps the two equal).
-- Every new server gets them; the owner may edit them or add custom roles.
create function public.remote_seed_roles() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.remote_roles (server_id, id, name, permissions, talkgroups) values
    (new.id, 'owner', 'Owner', array['live.view', 'live.spectrum', 'audio.listen', 'audio.talkgroups', 'audio.record',
      'history.events', 'history.recordings', 'control.tune', 'control.trunking', 'control.lists', 'control.session',
      'members.manage'], null),
    (new.id, 'operator', 'Operator', array['live.view', 'live.spectrum', 'audio.listen', 'history.events',
      'history.recordings', 'control.tune', 'control.trunking'], null),
    (new.id, 'listener', 'Listener', array['live.view', 'audio.listen'], null),
    (new.id, 'monitor', 'Monitor', array['live.view', 'live.spectrum'], null),
    (new.id, 'feed', 'Feed', array['audio.listen', 'audio.talkgroups'], '{}');
  return new;
end;
$$;
create trigger seed_roles after insert on public.remote_servers
  for each row execute function public.remote_seed_roles();

-- Row-level security helpers. They are security definer so that the policies of remote_servers and
-- remote_members can refer to each other without recursing. They only ever answer about auth.uid().
create function public.remote_owns(server uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.remote_servers where id = server and owner_id = auth.uid())
$$;

create function public.remote_is_member(server uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.remote_members
    where server_id = server and user_id = auth.uid() and (expires_at is null or expires_at > now()))
$$;

create function public.remote_owned_count() returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.remote_servers where owner_id = auth.uid()
$$;

-- A signaling topic is 'remote:<server uuid>', nothing else. Members of a server share its channel, so they can see
-- each other's offers (which carry network addresses); the host's pinned key and the signed handshake, not the channel,
-- decide who gets a connection.
create function public.remote_topic_server(topic text) returns uuid
language sql immutable set search_path = '' as $$
  select case when topic ~ '^remote:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then substr(topic, 8)::uuid end
$$;

-- The server's owner and its members in force may use the topic; anything else, including every other topic, is false.
create function public.remote_topic_allowed(topic text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(public.remote_owns(public.remote_topic_server(topic))
    or public.remote_is_member(public.remote_topic_server(topic)), false)
$$;

revoke all on function public.remote_seed_roles() from public, anon, authenticated;
revoke all on function public.remote_owns(uuid), public.remote_is_member(uuid), public.remote_owned_count(),
  public.remote_topic_server(text), public.remote_topic_allowed(text) from public, anon;
grant execute on function public.remote_owns(uuid), public.remote_is_member(uuid), public.remote_owned_count(),
  public.remote_topic_server(text), public.remote_topic_allowed(text) to authenticated;

do $$
declare
  table_name text;
begin
  foreach table_name in array array['remote_servers', 'remote_roles', 'remote_members', 'remote_invites'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from public, anon, authenticated', table_name);
  end loop;
end;
$$;

-- Servers: the owner manages them. A member reads the public row (name, host key) of the servers they belong to.
-- Insert and update are limited to columns the owner may set; the host key never changes, because invites pin it.
grant select, delete on public.remote_servers to authenticated;
grant insert (name, host_key) on public.remote_servers to authenticated;
grant update (name) on public.remote_servers to authenticated;
create policy servers_read on public.remote_servers for select to authenticated
  using (owner_id = (select auth.uid()) or public.remote_is_member(id));
create policy servers_create on public.remote_servers for insert to authenticated
  with check (owner_id = (select auth.uid()) and public.remote_owned_count() < 10);
create policy servers_rename on public.remote_servers for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy servers_delete on public.remote_servers for delete to authenticated
  using (owner_id = (select auth.uid()));

-- Roles: only the owner reads or edits them. Members learn their role from the host.
grant select, insert, update, delete on public.remote_roles to authenticated;
create policy roles_owner on public.remote_roles for all to authenticated
  using (public.remote_owns(server_id)) with check (public.remote_owns(server_id));

-- Members: a member reads only their own row (while it is in force); the owner reads, re-roles and removes members.
-- Nobody inserts rows directly: joining goes through remote_redeem_invite. Removing the row is the revocation.
grant select, delete on public.remote_members to authenticated;
grant update (role_id) on public.remote_members to authenticated;
create policy members_read on public.remote_members for select to authenticated
  using ((user_id = (select auth.uid()) and (expires_at is null or expires_at > now())) or public.remote_owns(server_id));
create policy members_change_role on public.remote_members for update to authenticated
  using (public.remote_owns(server_id)) with check (public.remote_owns(server_id));
create policy members_remove on public.remote_members for delete to authenticated
  using (public.remote_owns(server_id) or user_id = (select auth.uid()));

-- Invites: the owner creates, lists and deletes them. The use count is only ever changed by the redeem function.
grant select, delete on public.remote_invites to authenticated;
grant insert (server_id, role_id, token_hash, expires_at, max_uses, guest, guest_seconds) on public.remote_invites to authenticated;
create policy invites_read on public.remote_invites for select to authenticated
  using (public.remote_owns(server_id));
create policy invites_create on public.remote_invites for insert to authenticated
  with check (public.remote_owns(server_id));
create policy invites_delete on public.remote_invites for delete to authenticated
  using (public.remote_owns(server_id));

-- Joins the caller to the server the token belongs to. The token is hashed here and compared with the stored
-- hash. Unknown, expired and used-up invites all fail with the same message. A member who redeems again keeps
-- their role and uses nothing up; they only gain the device key.
create function public.remote_redeem_invite(invite_token text, device_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  inv public.remote_invites;
  srv public.remote_servers;
  mine public.remote_members;
  expiry timestamptz;
begin
  if me is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if invite_token is null or invite_token !~ '^[A-Za-z0-9_-]{22,64}$'
     or device_key is null or device_key !~ '^[A-Za-z0-9_-]{87}$' then
    raise exception 'Invalid invite' using errcode = '22023';
  end if;
  select * into inv from public.remote_invites
    where token_hash = sha256(convert_to(invite_token, 'UTF8')) for update;
  if inv.id is null or inv.expires_at <= now() or inv.use_count >= inv.max_uses then
    raise exception 'Invalid invite' using errcode = '22023';
  end if;
  select * into srv from public.remote_servers where id = inv.server_id;
  if srv.owner_id = me then
    raise exception 'Invalid invite' using errcode = '22023';
  end if;
  if exists (select 1 from public.remote_members
             where server_id = srv.id and user_id <> me and device_key = any(device_keys)) then
    raise exception 'Device key already in use' using errcode = '23505';
  end if;
  select * into mine from public.remote_members where server_id = srv.id and user_id = me for update;

  if mine.user_id is not null and (mine.expires_at is null or mine.expires_at > now()) then
    if not device_key = any(mine.device_keys) then
      update public.remote_members
        set device_keys = (mine.device_keys || device_key)[greatest(1, cardinality(mine.device_keys) - 3):]
        where server_id = srv.id and user_id = me;
    end if;
    return jsonb_build_object('server_id', srv.id, 'name', srv.name, 'host_key', srv.host_key,
      'role_id', mine.role_id, 'expires_at', mine.expires_at);
  end if;

  if (select count(*) from public.remote_members where server_id = srv.id) >= 50 then
    raise exception 'Server is full' using errcode = '54000';
  end if;
  expiry := case when inv.guest then now() + make_interval(secs => inv.guest_seconds) end;
  insert into public.remote_members (server_id, user_id, role_id, device_keys, expires_at)
    values (srv.id, me, inv.role_id, array[device_key], expiry)
    on conflict (server_id, user_id) do update
      set role_id = excluded.role_id, device_keys = excluded.device_keys,
          joined_at = now(), expires_at = excluded.expires_at;
  update public.remote_invites set use_count = use_count + 1 where id = inv.id;
  return jsonb_build_object('server_id', srv.id, 'name', srv.name, 'host_key', srv.host_key,
    'role_id', inv.role_id, 'expires_at', expiry);
end;
$$;

-- Registers another device key for the caller's own membership (keeps the newest five). A key that
-- another member of the server already holds is refused.
create function public.remote_register_device(server uuid, device_key text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  mine public.remote_members;
begin
  if me is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  if device_key is null or device_key !~ '^[A-Za-z0-9_-]{87}$' then
    raise exception 'Invalid device key' using errcode = '22023';
  end if;
  select * into mine from public.remote_members
    where server_id = server and user_id = me and (expires_at is null or expires_at > now()) for update;
  if mine.user_id is null then
    raise exception 'Not a member' using errcode = '42501';
  end if;
  if exists (select 1 from public.remote_members
             where server_id = server and user_id <> me and device_key = any(device_keys)) then
    raise exception 'Device key already in use' using errcode = '23505';
  end if;
  if not device_key = any(mine.device_keys) then
    update public.remote_members
      set device_keys = (mine.device_keys || device_key)[greatest(1, cardinality(mine.device_keys) - 3):]
      where server_id = server and user_id = me;
  end if;
end;
$$;

revoke all on function public.remote_redeem_invite(text, text), public.remote_register_device(uuid, text) from public, anon;
grant execute on function public.remote_redeem_invite(text, text), public.remote_register_device(uuid, text) to authenticated;

-- Realtime authorization for the signaling topics. A private channel is joined, and broadcast and presence
-- messages are sent and received, only when remote_topic_allowed says so. Policies on realtime.messages are
-- permissive and OR together; these cover only 'remote:' topics, and remote_topic_allowed is false for any
-- other topic. The block is skipped on a PostgreSQL without Supabase Realtime.
do $$
begin
  if to_regclass('realtime.messages') is not null then
    create policy remote_signaling_receive on realtime.messages for select to authenticated
      using (realtime.messages.extension in ('broadcast', 'presence')
        and public.remote_topic_allowed((select realtime.topic())));
    create policy remote_signaling_send on realtime.messages for insert to authenticated
      with check (realtime.messages.extension in ('broadcast', 'presence')
        and public.remote_topic_allowed((select realtime.topic())));
  end if;
end;
$$;
