-- A new hosted invite device is admitted only after the receiver verifies its P-256 proof.
-- PostgreSQL stores only digests; the receiver already holds the pinned signing identity.
create table remote_mailbox_private.invite_claims (
  id uuid not null default gen_random_uuid() unique,
  receiver uuid not null references public.remote_servers(id) on delete cascade,
  credential_hash bytea not null check (octet_length(credential_hash) = 32),
  invite_id uuid not null references public.remote_invites(id) on delete cascade,
  device_key text not null,
  proof text not null,
  expires_at timestamptz not null default (clock_timestamp() + interval '45 seconds'),
  denied boolean not null default false,
  primary key (receiver, credential_hash)
);
alter table remote_mailbox_private.invite_claims enable row level security;
create index remote_invite_claims_invite on remote_mailbox_private.invite_claims (invite_id);

-- A lost response may be retried with the same credential. Keep this path for older saved clients.
create or replace function public.remote_claim_invite(invite_token text, expected_host_key text,
  client_key text, credential text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  select jsonb_build_object('server_id', s.id, 'name', s.name, 'host_key', s.host_key,
      'role_id', g.role_id, 'expires_at', g.expires_at) into result
    from public.remote_invite_grants g
    join public.remote_invites i on i.id = g.invite_id
    join public.remote_servers s on s.id = g.server_id
    where invite_token ~ '^[A-Za-z0-9_-]{22,64}$' and i.invite_only
      and i.token_hash = sha256(convert_to(invite_token, 'UTF8'))
      and s.host_key = expected_host_key and g.device_key = client_key
      and g.credential_hash = remote_mailbox_private.credential_digest(credential)
      and g.revoked_at is null and (g.expires_at is null or g.expires_at > clock_timestamp());
  if result is null then raise exception 'Invalid or unavailable invite' using errcode = '22023'; end if;
  return result;
end;
$$;

-- Until the host approves, the request neither reserves the device key nor spends an invite use.
create function public.remote_claim_invite(invite_token text, expected_host_key text,
  client_key text, credential text, device_proof text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  digest bytea := remote_mailbox_private.credential_digest(credential);
  server uuid;
  inv public.remote_invites;
  pending remote_mailbox_private.invite_claims;
begin
  if digest is null or invite_token is null or invite_token !~ '^[A-Za-z0-9_-]{22,64}$'
    or client_key is null or client_key !~ '^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$'
    or device_proof is null or device_proof !~ '^[A-Za-z0-9_-]{86}$' then
    raise exception 'Invalid or unavailable invite' using errcode = '22023';
  end if;
  select s.id into server from public.remote_servers s join public.remote_invites i on i.server_id = s.id
    where i.token_hash = sha256(convert_to(invite_token, 'UTF8')) and i.invite_only
      and s.host_key = expected_host_key for no key update of s;
  select * into inv from public.remote_invites i where i.server_id = server and i.invite_only
    and i.token_hash = sha256(convert_to(invite_token, 'UTF8'));
  if inv.id is null then raise exception 'Invalid or unavailable invite' using errcode = '22023'; end if;
  if exists (select 1 from public.remote_invite_grants g where g.credential_hash = digest) then
    return public.remote_claim_invite(invite_token, expected_host_key, client_key, credential);
  end if;
  if inv.expires_at <= clock_timestamp() or inv.use_count >= inv.max_uses then
    raise exception 'Invalid or unavailable invite' using errcode = '22023';
  end if;
  delete from remote_mailbox_private.invite_claims c where c.receiver = server and c.expires_at <= clock_timestamp();
  select * into pending from remote_mailbox_private.invite_claims c where c.receiver = server and c.credential_hash = digest;
  if found then
    if pending.denied or pending.invite_id <> inv.id or pending.device_key <> client_key then
      raise exception 'Invalid or unavailable invite' using errcode = '22023';
    end if;
    return null;
  end if;
  if (select count(*) from remote_mailbox_private.invite_claims c where c.receiver = server) >= 64 then
    raise exception 'Receiver has too many pending claims' using errcode = '54000';
  end if;
  insert into remote_mailbox_private.invite_claims (receiver, credential_hash, invite_id, device_key, proof)
    values (server, digest, inv.id, client_key, device_proof);
  return null;
end;
$$;

-- Poll by the original capability. Only a still-pending claim returns null.
create function public.remote_invite_claim_status(invite_token text, expected_host_key text,
  client_key text, credential text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from remote_mailbox_private.invite_claims c
    join public.remote_invites i on i.id = c.invite_id
    join public.remote_servers s on s.id = c.receiver
    where invite_token ~ '^[A-Za-z0-9_-]{22,64}$'
      and i.token_hash = sha256(convert_to(invite_token, 'UTF8')) and s.host_key = expected_host_key
      and c.device_key = client_key and c.credential_hash = remote_mailbox_private.credential_digest(credential)
      and not c.denied and c.expires_at > clock_timestamp()
      and (i.expires_at is null or i.expires_at > clock_timestamp()) and i.use_count < i.max_uses
  ) then return null; end if;
  return public.remote_claim_invite(invite_token, expected_host_key, client_key, credential);
end;
$$;

create function remote_mailbox_private.read_invite_claims(receiver uuid) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(waiting)), '[]'::jsonb) from (
    select c.id, c.device_key, encode(i.token_hash, 'hex') as invite_digest,
      encode(c.credential_hash, 'hex') as credential_digest, c.proof
    from remote_mailbox_private.invite_claims c join public.remote_invites i on i.id = c.invite_id
    where c.receiver = $1 and not c.denied and c.expires_at > now()
    order by c.expires_at, c.credential_hash limit 8
  ) waiting
$$;

create function remote_mailbox_private.finish_invite_claim(receiver uuid, claim_id uuid, accepted boolean) returns void
language plpgsql set search_path = '' as $$
declare
  pending remote_mailbox_private.invite_claims;
  inv public.remote_invites;
  joined timestamptz;
begin
  perform 1 from public.remote_servers s where s.id = receiver for no key update;
  if not found then return; end if;
  select * into pending from remote_mailbox_private.invite_claims c
    where c.receiver = $1 and c.id = claim_id and not c.denied and c.expires_at > clock_timestamp();
  if not found then return; end if;
  select * into inv from public.remote_invites i where i.id = pending.invite_id for update;
  if not found then return; end if;
  joined := clock_timestamp();
  if accepted is true and pending.expires_at > joined
    and (inv.expires_at is null or inv.expires_at > joined) and inv.use_count < inv.max_uses
    and (select count(*) from public.remote_invite_grants g where g.server_id = receiver and g.revoked_at is null
      and (g.expires_at is null or g.expires_at > joined)) < 50 then
    insert into public.remote_invite_grants (invite_id, server_id, role_id, device_key, credential_hash, joined_at, expires_at)
      values (inv.id, receiver, inv.role_id, pending.device_key, pending.credential_hash, joined,
        case when inv.guest then joined + make_interval(secs => inv.guest_seconds) end)
      on conflict do nothing;
    if found then
      update public.remote_invites set use_count = use_count + 1 where id = inv.id;
      delete from remote_mailbox_private.invite_claims c where c.id = claim_id;
      return;
    end if;
  end if;
  update remote_mailbox_private.invite_claims c set denied = true where c.id = claim_id;
exception when sqlstate '54000' then
  -- The existing stored-grant ceiling is enforced by a trigger. Report this claim as refused.
  update remote_mailbox_private.invite_claims c set denied = true where c.receiver = $1 and c.id = claim_id;
end;
$$;

create function public.remote_host_invite_claims(receiver uuid, owner_credential text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  return remote_mailbox_private.read_invite_claims(receiver);
end;
$$;
create function public.remote_host_finish_invite_claim(receiver uuid, owner_credential text, claim_id uuid, accepted boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  perform remote_mailbox_private.finish_invite_claim(receiver, claim_id, accepted);
end;
$$;
create function public.remote_account_invite_claims(receiver uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then raise exception 'Not the receiver owner' using errcode = '42501'; end if;
  return remote_mailbox_private.read_invite_claims(receiver);
end;
$$;
create function public.remote_account_finish_invite_claim(receiver uuid, claim_id uuid, accepted boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.remote_owns(receiver) then raise exception 'Not the receiver owner' using errcode = '42501'; end if;
  perform remote_mailbox_private.finish_invite_claim(receiver, claim_id, accepted);
end;
$$;

revoke all on function remote_mailbox_private.read_invite_claims(uuid),
  remote_mailbox_private.finish_invite_claim(uuid, uuid, boolean),
  public.remote_claim_invite(text, text, text, text, text),
  public.remote_invite_claim_status(text, text, text, text),
  public.remote_host_invite_claims(uuid, text), public.remote_host_finish_invite_claim(uuid, text, uuid, boolean),
  public.remote_account_invite_claims(uuid), public.remote_account_finish_invite_claim(uuid, uuid, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.remote_claim_invite(text, text, text, text, text),
  public.remote_invite_claim_status(text, text, text, text),
  public.remote_host_invite_claims(uuid, text), public.remote_host_finish_invite_claim(uuid, text, uuid, boolean) to anon;
grant execute on function public.remote_account_invite_claims(uuid),
  public.remote_account_finish_invite_claim(uuid, uuid, boolean) to authenticated;

-- The host shows authenticated WebRTC clients as online; Realtime no longer carries presence.
do $$
begin
  if to_regclass('realtime.messages') is not null then
    alter policy remote_signaling_receive on realtime.messages
      using (extension = 'broadcast' and public.remote_topic_allowed((select realtime.topic())));
    alter policy remote_signaling_send on realtime.messages
      with check (extension = 'broadcast' and public.remote_topic_allowed((select realtime.topic())));
  end if;
end;
$$;
