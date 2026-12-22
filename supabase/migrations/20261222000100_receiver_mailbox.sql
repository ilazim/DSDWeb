-- Bounded signaling for signed receiver invites. Admission and membership live on the host.
create schema remote_mailbox_private;
revoke all on schema remote_mailbox_private from public, anon, authenticated, service_role;

create table remote_mailbox_private.invites (
  receiver uuid not null references public.remote_servers(id) on delete cascade,
  digest text not null check (digest ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz,
  primary key (receiver, digest)
);

-- Retain a short marker so cleanup can win even if the publish request was still in flight.
create table remote_mailbox_private.revoked (
  receiver uuid not null references public.remote_servers(id) on delete cascade,
  digest text not null check (digest ~ '^[a-f0-9]{64}$'),
  until_at timestamptz not null default (clock_timestamp() + interval '2 minutes'),
  primary key (receiver, digest)
);

create table remote_mailbox_private.attempts (
  id uuid primary key default gen_random_uuid(),
  receiver uuid not null,
  invite_digest text not null,
  credential_hash bytea not null,
  relay boolean not null,
  expires_at timestamptz not null default (clock_timestamp() + interval '65 seconds'),
  state text not null default 'open' check (state in ('open', 'queued', 'claimed', 'answered', 'denied', 'cancelled')),
  offer text,
  offer_hash bytea,
  answer text,
  member_deadline timestamptz,
  member_scope text check (member_scope ~ '^[a-f0-9]{64}$'),
  foreign key (receiver, invite_digest) references remote_mailbox_private.invites on delete cascade,
  unique (receiver, credential_hash)
);
create index remote_mailbox_attempts_receiver on remote_mailbox_private.attempts (receiver, expires_at);
alter table remote_mailbox_private.invites enable row level security;
alter table remote_mailbox_private.revoked enable row level security;
alter table remote_mailbox_private.attempts enable row level security;

create function remote_mailbox_private.credential_digest(credential text) returns bytea
language sql immutable strict set search_path = '' as $$
  select case when credential ~ '^[A-Za-z0-9_-]{43}$' then sha256(convert_to(credential, 'UTF8')) end
$$;

-- Keep owner changes and allocations for one receiver ordered, including with receiver deletion.
create function public.remote_receiver_publish(receiver uuid, owner_credential text, host_key text,
  invite_digest text, valid_until timestamptz) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  perform 1 from public.remote_servers s where s.id = receiver and s.host_key = $3 for no key update;
  if not found or invite_digest is null or invite_digest !~ '^[a-f0-9]{64}$'
    or (valid_until is not null and (valid_until <= clock_timestamp() or valid_until > clock_timestamp() + interval '31 days')) then
    return false;
  end if;
  delete from remote_mailbox_private.invites i where i.receiver = $1 and i.expires_at <= clock_timestamp();
  delete from remote_mailbox_private.revoked r where r.receiver = $1 and r.until_at <= clock_timestamp();
  if exists (select 1 from remote_mailbox_private.revoked r where r.receiver = $1 and r.digest = $4) then return false; end if;
  if exists (select 1 from remote_mailbox_private.invites i where i.receiver = $1 and i.digest = $4) then
    return exists (select 1 from remote_mailbox_private.invites i where i.receiver = $1 and i.digest = $4
      and i.expires_at is not distinct from $5);
  end if;
  if (select count(*) from remote_mailbox_private.invites i where i.receiver = $1) >= 50 then return false; end if;
  insert into remote_mailbox_private.invites values ($1, $4, $5);
  return true;
end;
$$;

create function public.remote_receiver_revoke(receiver uuid, owner_credential text, invite_digest text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  perform 1 from public.remote_servers s where s.id = receiver for no key update;
  if not found or invite_digest is null or invite_digest !~ '^[a-f0-9]{64}$' then return; end if;
  delete from remote_mailbox_private.invites i where i.receiver = $1 and i.digest = $3;
  delete from remote_mailbox_private.revoked r where r.receiver = $1 and r.until_at <= clock_timestamp();
  if (select count(*) from remote_mailbox_private.revoked r where r.receiver = $1) >= 100 then
    delete from remote_mailbox_private.revoked r where r.receiver = $1 and r.digest = (
      select oldest.digest from remote_mailbox_private.revoked oldest where oldest.receiver = $1 order by oldest.until_at limit 1);
  end if;
  insert into remote_mailbox_private.revoked (receiver, digest) values ($1, $3)
    on conflict do nothing;
end;
$$;

create function public.remote_receiver_open_attempt(receiver uuid, host_key text, invite_token text,
  credential text, use_relay boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  token_digest text;
  attempt_digest bytea := remote_mailbox_private.credential_digest(credential);
  invite_deadline timestamptz;
  previous remote_mailbox_private.attempts;
  attempt_id uuid;
begin
  if invite_token is null or invite_token !~ '^[A-Za-z0-9_-]{16,43}$' or attempt_digest is null or use_relay is null then
    return null;
  end if;
  token_digest := encode(sha256(convert_to(invite_token, 'UTF8')), 'hex');
  perform 1 from public.remote_servers s where s.id = receiver and s.host_key = $2 for no key update;
  if not found then return null; end if;
  select i.expires_at into invite_deadline from remote_mailbox_private.invites i
    where i.receiver = $1 and i.digest = token_digest and (i.expires_at is null or i.expires_at > clock_timestamp());
  if not found then return null; end if;
  delete from remote_mailbox_private.attempts a where a.receiver = $1 and a.expires_at <= clock_timestamp();
  select * into previous from remote_mailbox_private.attempts a where a.receiver = $1 and a.credential_hash = attempt_digest;
  if found then
    if previous.invite_digest <> token_digest or previous.relay <> use_relay or previous.state = 'cancelled' then return null; end if;
    return jsonb_build_object('id', previous.id);
  end if;
  if (select count(*) from remote_mailbox_private.attempts a where a.receiver = $1) >= 64 then
    return jsonb_build_object('busy', true);
  end if;
  insert into remote_mailbox_private.attempts (receiver, invite_digest, credential_hash, relay, expires_at)
    values ($1, token_digest, attempt_digest, use_relay, least(invite_deadline, clock_timestamp() + interval '65 seconds'))
    returning id into attempt_id;
  return jsonb_build_object('id', attempt_id);
end;
$$;

create function public.remote_receiver_submit_offer(receiver uuid, attempt uuid, credential text, description text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if description is null or octet_length(description) > 16384 or description !~ '^dsdweb-pair1\.[A-Za-z0-9_-]+$' then return false; end if;
  update remote_mailbox_private.attempts a set
    state = case when a.state = 'open' then 'queued' else a.state end,
    offer = case when a.state = 'open' then description else a.offer end,
    offer_hash = coalesce(a.offer_hash, sha256(convert_to(description, 'UTF8')))
    where a.receiver = $1 and a.id = attempt and a.credential_hash = remote_mailbox_private.credential_digest(credential)
      and a.expires_at > clock_timestamp() and a.state not in ('denied', 'cancelled')
      and (a.state = 'open' or a.offer_hash = sha256(convert_to(description, 'UTF8')));
  return found;
end;
$$;

create function public.remote_receiver_take_offers(receiver uuid, owner_credential text, batch_limit integer default 8) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  delete from remote_mailbox_private.attempts a where a.receiver = $1 and a.expires_at <= clock_timestamp();
  with queued as (
    select a.id, a.invite_digest, a.relay, a.offer from remote_mailbox_private.attempts a
      where a.receiver = $1 and a.state = 'queued' and a.expires_at > clock_timestamp()
      order by a.expires_at, a.id limit greatest(0, least(batch_limit, 8)) for update skip locked
  ), claimed as (
    update remote_mailbox_private.attempts a set state = 'claimed', offer = null from queued q where a.id = q.id returning q.*
  ) select coalesce(jsonb_agg(to_jsonb(claimed)), '[]'::jsonb) into result from claimed;
  return result;
end;
$$;

create function public.remote_receiver_claim_active(receiver uuid, owner_credential text, attempt uuid, invite_digest text,
  answered boolean default false) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  return exists (select 1 from remote_mailbox_private.attempts a where a.receiver = $1 and a.id = attempt
    and a.invite_digest = $4 and a.state = case when answered then 'answered' else 'claimed' end and a.expires_at > clock_timestamp()
    and (a.member_deadline is null or a.member_deadline > clock_timestamp()));
end;
$$;

create function public.remote_receiver_finish(receiver uuid, owner_credential text, attempt uuid, invite_digest text,
  description text, member_deadline timestamptz, member_scope text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  if description is not null and (member_scope is null or member_scope !~ '^[a-f0-9]{64}$'
    or octet_length(description) > 16384 or description !~ '^dsdweb1\.[A-Za-z0-9_-]+$'
    or ($6 is not null and $6 <= clock_timestamp())) then return false; end if;
  update remote_mailbox_private.attempts a set state = case when description is null then 'denied' else 'answered' end,
    answer = description, member_deadline = $6, member_scope = $7
    where a.receiver = $1 and a.id = attempt and a.invite_digest = $4 and a.state = 'claimed' and a.expires_at > clock_timestamp();
  return found;
end;
$$;

create function public.remote_receiver_read_answer(receiver uuid, attempt uuid, credential text) returns jsonb
language sql security definer set search_path = '' as $$
  select jsonb_build_object('state', a.state, 'answer', a.answer) from remote_mailbox_private.attempts a
    where a.receiver = $1 and a.id = attempt and a.credential_hash = remote_mailbox_private.credential_digest(credential)
      and a.expires_at > clock_timestamp() and (a.member_deadline is null or a.member_deadline > clock_timestamp())
$$;

create function public.remote_receiver_cancel(receiver uuid, attempt uuid, credential text) returns void
language sql security definer set search_path = '' as $$
  update remote_mailbox_private.attempts a set state = 'cancelled', offer = null, offer_hash = null, answer = null, member_deadline = null, member_scope = null
    where a.receiver = $1 and (attempt is null or a.id = attempt) and a.credential_hash = remote_mailbox_private.credential_digest(credential)
      and a.state <> 'cancelled'
$$;

-- Both mailbox types share the operator approval and total receiver budget. Only the budget key differs.
create table remote_mailbox_private.relay_budget (
  receiver uuid not null,
  invite_digest text not null,
  member_scope text not null,
  host boolean not null,
  hour_bucket bigint not null,
  issued integer not null,
  primary key (receiver, invite_digest, member_scope, host),
  foreign key (receiver, invite_digest) references remote_mailbox_private.invites on delete cascade
);
alter table remote_mailbox_private.relay_budget enable row level security;

create function remote_relay_private.issue(receiver uuid, legacy_grant uuid, invite_digest text,
  member_scope text, for_host boolean, member_deadline timestamptz, receipt_deadline timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  relay remote_relay_private.config;
  approval_deadline timestamptz;
  issued_at timestamptz;
  expires bigint;
  bucket bigint;
  username text;
begin
  select * into relay from remote_relay_private.config for share;
  if not found then return null; end if;
  select r.expires_at into approval_deadline from remote_relay_private.receivers r where r.server_id = receiver for update;
  if not found then return null; end if;
  issued_at := clock_timestamp();
  if receipt_deadline is not null and receipt_deadline <= issued_at then return null; end if;
  expires := floor(extract(epoch from least(issued_at + interval '1 hour', approval_deadline, member_deadline)));
  if expires <= extract(epoch from issued_at) + 10 then return null; end if;
  bucket := floor(extract(epoch from issued_at) / 3600);
  if exists (select 1 from remote_relay_private.receivers where server_id = receiver and hour_bucket = bucket and issued >= 120) then
    return null;
  end if;
  if legacy_grant is not null then
    insert into remote_relay_private.grant_budget as b (grant_id, host, hour_bucket, issued) values (legacy_grant, for_host, bucket, 1)
      on conflict on constraint grant_budget_pkey do update set hour_bucket = excluded.hour_bucket,
        issued = case when b.hour_bucket = bucket then b.issued + 1 else 1 end
        where b.hour_bucket <> bucket or b.issued < 12;
  else
    delete from remote_mailbox_private.relay_budget b where b.receiver = $1 and b.hour_bucket < bucket;
    insert into remote_mailbox_private.relay_budget as b values ($1, $3, $4, for_host, bucket, 1)
      on conflict on constraint relay_budget_pkey do update set hour_bucket = excluded.hour_bucket,
        issued = case when b.hour_bucket = bucket then b.issued + 1 else 1 end
        where b.hour_bucket <> bucket or b.issued < 12;
  end if;
  if not found then return null; end if;
  update remote_relay_private.receivers set hour_bucket = bucket,
    issued = case when hour_bucket = bucket then issued + 1 else 1 end where server_id = receiver;
  username := expires::text || ':' || encode(extensions.hmac(
    convert_to('dsdweb/turn/v1:' || coalesce(legacy_grant::text, receiver::text || ':' || invite_digest || ':' || member_scope)
      || ':' || for_host::text, 'UTF8'), convert_to(relay.auth_secret, 'UTF8'), 'sha256'), 'hex');
  return jsonb_build_object('username', username,
    'credential', encode(extensions.hmac(convert_to(username, 'UTF8'), convert_to(relay.auth_secret, 'UTF8'), 'sha1'), 'base64'),
    'urls', jsonb_build_array('turn:' || relay.hostname || ':' || relay.udp_port || '?transport=udp',
      'turns:' || relay.hostname || ':' || relay.tls_port || '?transport=tcp'));
end;
$$;

create or replace function public.remote_mint_relay(receiver uuid, grant_id uuid, for_host boolean) returns jsonb
language plpgsql set search_path = '' as $$
declare grant_deadline timestamptz;
begin
  perform 1 from public.remote_servers s where s.id = receiver for key share;
  if not found then return null; end if;
  select g.expires_at into grant_deadline from public.remote_invite_grants g
    where g.id = grant_id and g.server_id = receiver and g.revoked_at is null
      and (g.expires_at is null or g.expires_at > clock_timestamp()) for share;
  if not found then return null; end if;
  return remote_relay_private.issue(receiver, grant_id, null, null, for_host, grant_deadline, null);
end;
$$;

-- The direct answer is a receipt for local admission, not a durable grant. Only its attempt holder can mint.
create function public.remote_receiver_guest_relay(receiver uuid, attempt uuid, credential text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare receipt remote_mailbox_private.attempts;
begin
  perform 1 from public.remote_servers s where s.id = receiver for key share;
  select * into receipt from remote_mailbox_private.attempts a
    where a.receiver = $1 and a.id = attempt and a.credential_hash = remote_mailbox_private.credential_digest(credential)
      and a.state = 'answered' and not a.relay and a.expires_at > clock_timestamp() for share;
  if not found then return null; end if;
  return remote_relay_private.issue(receiver, null, receipt.invite_digest, receipt.member_scope, false,
    receipt.member_deadline, receipt.expires_at);
end;
$$;

-- Called by the owner after the relay offer's signed device was confirmed to still be a local member.
create function public.remote_receiver_host_relay(receiver uuid, owner_credential text, attempt uuid, invite_digest text,
  member_scope text, member_deadline timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare attempt_deadline timestamptz;
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  if member_scope is null or member_scope !~ '^[a-f0-9]{64}$' then return null; end if;
  perform 1 from public.remote_servers s where s.id = receiver for key share;
  select a.expires_at into attempt_deadline from remote_mailbox_private.attempts a
    where a.receiver = $1 and a.id = attempt and a.invite_digest = $4 and a.state = 'claimed' and a.relay
      and a.expires_at > clock_timestamp() for share;
  if not found then return null; end if;
  return remote_relay_private.issue(receiver, null, invite_digest, member_scope, true, member_deadline, attempt_deadline);
end;
$$;

revoke all on function remote_relay_private.issue(uuid, uuid, text, text, boolean, timestamptz, timestamptz),
  public.remote_receiver_guest_relay(uuid, uuid, text), public.remote_receiver_host_relay(uuid, text, uuid, text, text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.remote_receiver_guest_relay(uuid, uuid, text),
  public.remote_receiver_host_relay(uuid, text, uuid, text, text, timestamptz) to anon;

revoke all on function public.remote_receiver_publish(uuid, text, text, text, timestamptz),
  public.remote_receiver_revoke(uuid, text, text), public.remote_receiver_open_attempt(uuid, text, text, text, boolean),
  public.remote_receiver_submit_offer(uuid, uuid, text, text), public.remote_receiver_take_offers(uuid, text, integer),
  public.remote_receiver_claim_active(uuid, text, uuid, text, boolean), public.remote_receiver_finish(uuid, text, uuid, text, text, timestamptz, text),
  public.remote_receiver_read_answer(uuid, uuid, text), public.remote_receiver_cancel(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.remote_receiver_publish(uuid, text, text, text, timestamptz),
  public.remote_receiver_revoke(uuid, text, text), public.remote_receiver_open_attempt(uuid, text, text, text, boolean),
  public.remote_receiver_submit_offer(uuid, uuid, text, text), public.remote_receiver_take_offers(uuid, text, integer),
  public.remote_receiver_claim_active(uuid, text, uuid, text, boolean), public.remote_receiver_finish(uuid, text, uuid, text, text, timestamptz, text),
  public.remote_receiver_read_answer(uuid, uuid, text), public.remote_receiver_cancel(uuid, uuid, text) to anon;
