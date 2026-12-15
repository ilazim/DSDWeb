-- Owner must not carry audio.talkgroups: it is a limit, and with no talkgroup list it allows no talkgroup at all,
-- which silenced Owner. New servers get the corrected role; existing unedited Owner roles are repaired.

create or replace function public.remote_seed_roles() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.remote_roles (server_id, id, name, permissions, talkgroups) values
    (new.id, 'owner', 'Owner', array['live.view', 'live.spectrum', 'audio.listen', 'audio.record',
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
revoke all on function public.remote_seed_roles() from public, anon, authenticated;

-- Roles with a talkgroup list were chosen by the owner and are left alone.
update public.remote_roles
  set permissions = array_remove(permissions, 'audio.talkgroups')
  where id = 'owner' and talkgroups is null and 'audio.talkgroups' = any (permissions);
