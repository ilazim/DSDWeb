-- Older keys still expire at redemption only. Existing grants keep their recorded deadline.
alter table public.remote_invites
  alter column expires_at drop not null,
  add column bound_access boolean not null default false,
  add column invite_name text check (char_length(invite_name) <= 64),
  add column host_comment text check (char_length(host_comment) <= 500),
  add check (not bound_access or invite_only),
  add check (expires_at is not null or bound_access);

-- Authenticated account owners already have owner-scoped SELECT/DELETE and column-scoped INSERT.
grant insert (bound_access, invite_name, host_comment) on public.remote_invites to authenticated;
grant select (invite_id) on public.remote_invite_grants to authenticated;

create function public.remote_host_create_invite_with_policy(receiver uuid, owner_credential text, role_id text,
  invite_hash bytea, valid_hours integer, allowed_uses integer, guest_seconds integer, invite_name text, host_comment text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  created timestamptz := clock_timestamp();
begin
  perform public.remote_host_authorize(receiver, owner_credential);
  if valid_hours is not null and valid_hours not between 1 and 720 then
    raise exception 'Invite validity must be between 1 and 720 hours' using errcode = '22023';
  end if;
  perform 1 from public.remote_servers where id = receiver for no key update;
  if (select count(*) from public.remote_invites where server_id = receiver) >= 50 then
    raise exception 'Receiver has reached its invite limit. Revoke an old invite first.' using errcode = '54000';
  end if;
  insert into public.remote_invites (server_id, role_id, token_hash, created_at, expires_at, max_uses, guest,
    guest_seconds, invite_only, bound_access, invite_name, host_comment)
  values (receiver, role_id, invite_hash, created, created + make_interval(hours => valid_hours), allowed_uses,
    guest_seconds is not null, guest_seconds, true, true, nullif(btrim(invite_name), ''), nullif(btrim(host_comment), ''));
end;
$$;
revoke all on function public.remote_host_create_invite_with_policy(uuid, text, text, bytea, integer, integer, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.remote_host_create_invite_with_policy(uuid, text, text, bytea, integer, integer, integer, text, text)
  to anon;

-- Admission already supplies the guest deadline and locks the invite. On a new grant only,
-- cap that deadline by the invite's expiry. PostgreSQL LEAST ignores null unless both are null.
-- Every existing credential check (claim retry, mailbox, presence) uses the stored grant deadline.
create function public.remote_bound_invite_grant() returns trigger
language plpgsql set search_path = '' as $$
begin
  select least(new.expires_at, case when i.bound_access then i.expires_at end) into new.expires_at
    from public.remote_invites i where i.id = new.invite_id;
  return new;
end;
$$;
revoke all on function public.remote_bound_invite_grant() from public, anon, authenticated;

-- The legacy guest deadline can exceed the invite expiry, so only bound invites participate.
create trigger remote_bound_invite_grant before insert on public.remote_invite_grants
  for each row execute function public.remote_bound_invite_grant();

create or replace function public.remote_host_state(receiver uuid, owner_credential text) returns jsonb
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
    'grants', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'invite_id', g.invite_id, 'invite_name', i.invite_name,
      'device_key', g.device_key, 'role_id', g.role_id, 'expires_at', g.expires_at) order by g.joined_at)
      from public.remote_invite_grants g join public.remote_invites i on i.id = g.invite_id where g.server_id = receiver
      and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())), '[]'::jsonb));
end;
$$;
