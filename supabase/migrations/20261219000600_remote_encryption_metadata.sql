-- The `live.encryption` permission ("Encryption metadata"): a role that holds it sees who is talking on encrypted calls
-- (talkgroup, radio, names, slot) and their algorithm and key id. Without it a role only learns that an encrypted call is
-- on the air. It is separate from `audio.decrypted`, which still controls decrypted audio.
-- Additive: widens the allowed names and the size limit, gives new servers the permission on Owner and Operator, and gives
-- existing Owner and Operator rows it only while they still equal the built-in set exactly. Customised rows are left alone.

-- The permission list is checked in one place; the host RPCs (remote_host_save_role) insert through the same column.
alter table public.remote_roles drop constraint remote_roles_permissions_check;
alter table public.remote_roles add constraint remote_roles_permissions_check
  check (cardinality(permissions) <= 14 and permissions <@ array[
    'live.view', 'live.spectrum', 'live.encryption', 'audio.listen', 'audio.talkgroups', 'audio.decrypted', 'audio.record',
    'history.events', 'history.recordings', 'control.tune', 'control.trunking', 'control.lists',
    'control.session', 'members.manage']);

-- The built-in roles, as in packages/remote/src/permissions.ts (a test keeps the two equal).
create or replace function public.remote_seed_roles() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.remote_roles (server_id, id, name, permissions, talkgroups) values
    (new.id, 'owner', 'Owner', array['live.view', 'live.spectrum', 'live.encryption', 'audio.listen', 'audio.record',
      'history.events', 'history.recordings', 'control.tune', 'control.trunking', 'control.lists', 'control.session',
      'members.manage'], null),
    (new.id, 'operator', 'Operator', array['live.view', 'live.spectrum', 'live.encryption', 'audio.listen', 'history.events',
      'history.recordings', 'control.tune', 'control.trunking'], null),
    (new.id, 'listener', 'Listener', array['live.view', 'audio.listen'], null),
    (new.id, 'monitor', 'Monitor', array['live.view', 'live.spectrum'], null),
    (new.id, 'feed', 'Feed', array['audio.listen', 'audio.talkgroups'], '{}');
  return new;
end;
$$;
revoke all on function public.remote_seed_roles() from public, anon, authenticated;

-- Existing built-in rows: the app derives built-in roles from its own code and ignores these rows, which only keep member
-- role ids valid, so this keeps the rows equal to the app. Only a row that still holds exactly the previous built-in set is
-- changed (compared as sets, in any order); one an owner edited, or gave a talkgroup list, is not touched.
update public.remote_roles
  set permissions = array_append(permissions, 'live.encryption')
  where id = 'owner' and talkgroups is null
    and permissions <@ array['live.view', 'live.spectrum', 'audio.listen', 'audio.record', 'history.events', 'history.recordings',
      'control.tune', 'control.trunking', 'control.lists', 'control.session', 'members.manage']
    and permissions @> array['live.view', 'live.spectrum', 'audio.listen', 'audio.record', 'history.events', 'history.recordings',
      'control.tune', 'control.trunking', 'control.lists', 'control.session', 'members.manage'];

update public.remote_roles
  set permissions = array_append(permissions, 'live.encryption')
  where id = 'operator' and talkgroups is null
    and permissions <@ array['live.view', 'live.spectrum', 'audio.listen', 'history.events', 'history.recordings',
      'control.tune', 'control.trunking']
    and permissions @> array['live.view', 'live.spectrum', 'audio.listen', 'history.events', 'history.recordings',
      'control.tune', 'control.trunking'];
