-- Optional coturn for hosted invite access. Applying this migration enables no receivers.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
do $$
begin
  if to_regprocedure('extensions.hmac(bytea,bytea,text)') is null then
    raise exception 'The relay requires pgcrypto in the extensions schema';
  end if;
end;
$$;

create schema remote_relay_private;
revoke all on schema remote_relay_private from public, anon, authenticated, service_role;

-- Admin-only configuration. A single relay serves this backend; the RPC never returns its secret.
create table remote_relay_private.config (
  singleton boolean primary key default true check (singleton),
  hostname text not null check (char_length(hostname) <= 253 and hostname ~
    '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
  udp_port integer not null default 3478 check (udp_port between 1 and 65535),
  tls_port integer not null default 5349 check (tls_port between 1 and 65535),
  auth_secret text not null check (auth_secret ~ '^[A-Za-z0-9_-]{43,128}$')
);

-- The operator approves a receiver, not an account (device-owned receivers have no owner_id).
create table remote_relay_private.receivers (
  server_id uuid primary key references public.remote_servers(id) on delete cascade,
  expires_at timestamptz,
  hour_bucket bigint not null default 0,
  issued integer not null default 0
);

create table remote_relay_private.grant_budget (
  grant_id uuid not null references public.remote_invite_grants(id) on delete cascade,
  host boolean not null,
  hour_bucket bigint not null,
  issued integer not null,
  primary key (grant_id, host)
);

alter table remote_relay_private.config enable row level security;
alter table remote_relay_private.receivers enable row level security;
alter table remote_relay_private.grant_budget enable row level security;
revoke all on remote_relay_private.config, remote_relay_private.receivers, remote_relay_private.grant_budget
  from public, anon, authenticated, service_role;

-- Called only after an entry point has authorized the receiver owner or the hashed invite credential.
create function public.remote_mint_relay(receiver uuid, grant_id uuid, for_host boolean) returns jsonb
language plpgsql set search_path = '' as $$
declare
  relay remote_relay_private.config;
  grant_deadline timestamptz;
  approval_deadline timestamptz;
  issued_at timestamptz;
  expires bigint;
  bucket bigint;
  username text;
begin
  select * into relay from remote_relay_private.config for share;
  if not found then return null; end if;

  -- A receiver delete must wait before cascading into approvals or grants.
  perform 1 from public.remote_servers s where s.id = receiver for key share;
  if not found then return null; end if;

  -- Lock the grant through issuance, so a concurrent revoke or invite deletion is ordered with the mint.
  select g.expires_at into grant_deadline from public.remote_invite_grants g
    where g.id = grant_id and g.server_id = receiver and g.revoked_at is null
      and (g.expires_at is null or g.expires_at > clock_timestamp()) for share;
  if not found then return null; end if;

  select r.expires_at into approval_deadline from remote_relay_private.receivers r where r.server_id = receiver for update;
  if not found then return null; end if;
  issued_at := clock_timestamp();
  expires := floor(extract(epoch from least(issued_at + interval '1 hour', approval_deadline, grant_deadline)));
  if expires <= extract(epoch from issued_at) + 10 then return null; end if;

  -- Fixed UTC-hour windows. One guest cannot consume the whole receiver budget; both peers need credentials.
  bucket := floor(extract(epoch from issued_at) / 3600);
  if exists (select 1 from remote_relay_private.receivers where server_id = receiver and hour_bucket = bucket and issued >= 120) then
    return null;
  end if;
  insert into remote_relay_private.grant_budget as b (grant_id, host, hour_bucket, issued) values ($2, for_host, bucket, 1)
    on conflict on constraint grant_budget_pkey do update set hour_bucket = excluded.hour_bucket,
      issued = case when b.hour_bucket = bucket then b.issued + 1 else 1 end
      where b.hour_bucket <> bucket or b.issued < 12;
  if not found then return null; end if;
  update remote_relay_private.receivers set hour_bucket = bucket,
    issued = case when hour_bucket = bucket then issued + 1 else 1 end where server_id = receiver;

  -- Stable opaque suffix per grant and side, so REST-aware coturn can account for repeat allocations.
  username := expires::text || ':' || encode(extensions.hmac(
    convert_to('dsdweb/turn/v1:' || grant_id::text || ':' || for_host::text, 'UTF8'),
    convert_to(relay.auth_secret, 'UTF8'), 'sha256'), 'hex');
  return jsonb_build_object('username', username,
    'credential', encode(extensions.hmac(convert_to(username, 'UTF8'), convert_to(relay.auth_secret, 'UTF8'), 'sha1'), 'base64'),
    'urls', jsonb_build_array('turn:' || relay.hostname || ':' || relay.udp_port || '?transport=udp',
      'turns:' || relay.hostname || ':' || relay.tls_port || '?transport=tcp'));
end;
$$;

create function public.remote_host_relay_credentials(receiver uuid, owner_credential text, grant_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  return public.remote_mint_relay(receiver, grant_id, true);
end;
$$;

create function public.remote_invite_relay_credentials(receiver uuid, credential text) returns jsonb
language sql security definer set search_path = '' as $$
  select public.remote_mint_relay(receiver, g.id, false) from public.remote_invite_grants g
    join public.remote_host_credentials c on c.server_id = g.server_id
    where credential ~ '^[A-Za-z0-9_-]{43}$' and g.credential_hash = sha256(convert_to(credential, 'UTF8'))
      and g.server_id = receiver and g.revoked_at is null and (g.expires_at is null or g.expires_at > clock_timestamp())
$$;

revoke all on function public.remote_mint_relay(uuid, uuid, boolean), public.remote_host_relay_credentials(uuid, text, uuid),
  public.remote_invite_relay_credentials(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.remote_host_relay_credentials(uuid, text, uuid), public.remote_invite_relay_credentials(uuid, text) to anon;
