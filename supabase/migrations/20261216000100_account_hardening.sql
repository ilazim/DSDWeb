-- Account hardening: server-assigned ordering, tombstone purge and account deletion.
-- Plain PostgreSQL plus Supabase's auth.uid() and auth.users; no Edge Functions or cron.

-- Tombstones deleted longer ago than this are purged on the owner's next sync.
create function public.sync_tombstone_retention() returns interval
language sql immutable set search_path = '' as $$ select interval '90 days' $$;

-- The server alone assigns the ordering timestamp. Client values are ignored on every insert
-- and update, including direct table writes, so a device clock can neither win nor lose a
-- conflict: the write that reaches the server last is the newest. deleted_at is set to the
-- server time of the deletion and kept while the row stays deleted.
create or replace function public.set_sync_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := date_trunc('milliseconds', clock_timestamp());
  if tg_op = 'UPDATE' then
    new.updated_at := greatest(new.updated_at, old.updated_at + interval '1 millisecond');
  end if;
  if new.deleted_at is not null then
    new.deleted_at := case when tg_op = 'UPDATE' and old.deleted_at is not null
      then old.deleted_at else new.updated_at end;
  end if;
  return new;
end;
$$;

-- Owners may hard-delete only their own expired tombstones. The permissive owner_rows policy
-- scopes the owner; the restrictive policy limits which of their rows can be deleted.
do $$
declare
  table_name text;
begin
  foreach table_name in array array['profiles', 'radio_profiles', 'systems', 'channel_maps',
                                    'talkgroup_lists', 'talkgroup_rows', 'settings'] loop
    execute format('grant delete on public.%I to authenticated', table_name);
    execute format('create policy purge_expired_tombstones on public.%I as restrictive for delete to authenticated
      using (deleted_at is not null and deleted_at < now() - public.sync_tombstone_retention())', table_name);
    execute format('create index %I on public.%I (owner_id, deleted_at) where deleted_at is not null',
      table_name || '_tombstones', table_name);
  end loop;
end;
$$;

create function public.purge_sync_tombstones() returns integer
language plpgsql security invoker set search_path = '' as $$
declare
  owner uuid := auth.uid();
  table_name text;
  removed integer;
  total integer := 0;
begin
  if owner is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  foreach table_name in array array['profiles', 'radio_profiles', 'systems', 'channel_maps',
                                    'talkgroup_lists', 'talkgroup_rows', 'settings'] loop
    execute format('delete from public.%I where owner_id = $1 and deleted_at is not null
      and deleted_at < now() - public.sync_tombstone_retention()', table_name) using owner;
    get diagnostics removed = row_count;
    total := total + removed;
  end loop;
  return total;
end;
$$;

revoke all on function public.purge_sync_tombstones() from public, anon;
grant execute on function public.purge_sync_tombstones() to authenticated;

-- Compare-and-swap on the server's own version. sync_base is the updated_at the server gave the
-- row the last time this device saw it; null means the device believes it is creating the row.
--  * The write is applied, and stamped by the server, only if the stored version still equals
--    sync_base (or the row does not exist and sync_base is null). Otherwise the stored row is
--    returned unchanged and the device adopts it. The first write to reach the server wins;
--    device clocks play no part.
--  * If the device knew the row (sync_base set) but it is gone (purged) or is an expired
--    tombstone, null is returned and the device drops its copy, so a device that was offline
--    past the retention period cannot resurrect purged rows.
drop function public.apply_sync_row(uuid, text, jsonb);
create function public.apply_sync_row(sync_owner uuid, sync_table text, sync_row jsonb,
                                      sync_base timestamptz default null) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  owner uuid := auth.uid();
  row_id uuid := (sync_row ->> 'id')::uuid;
  columns text;
  assignments text;
  present boolean;
  winner jsonb;
begin
  if owner is null or owner is distinct from sync_owner then
    raise exception 'Sync account does not match the session' using errcode = '42501';
  end if;
  if sync_table is null or sync_table not in ('profiles', 'radio_profiles', 'systems', 'channel_maps',
                                               'talkgroup_lists', 'talkgroup_rows', 'settings') then
    raise exception 'Unknown sync table' using errcode = '22023';
  end if;
  if sync_base is not null then
    execute format('select exists (select 1 from public.%I where owner_id = $1 and id = $2
      and not (deleted_at is not null and deleted_at < now() - public.sync_tombstone_retention()))',
      sync_table) into present using owner, row_id;
    if not present then
      return null;
    end if;
  end if;
  if sync_table = 'channel_maps' then
    select jsonb_set(sync_row, '{entries}', coalesce(jsonb_agg(jsonb_build_object(
      'channel_number', item -> 'channel_number', 'frequency_hz', item -> 'frequency_hz',
      'name', item -> 'name', 'mode', item -> 'mode') order by ord), '[]'::jsonb)) into sync_row
    from jsonb_array_elements(sync_row -> 'entries') with ordinality as entries(item, ord);
  end if;
  select string_agg(format('%I', column_name), ', ' order by ordinal_position),
         string_agg(format('%1$I = excluded.%1$I', column_name), ', ' order by ordinal_position)
    into columns, assignments
    from information_schema.columns
    where table_schema = 'public' and table_name = sync_table and column_name not in ('owner_id', 'id');

  execute format('insert into public.%1$I as target (owner_id, id, %2$s)
    select $1, $2, %2$s from jsonb_populate_record(null::public.%1$I, $3)
    on conflict (owner_id, id) do update set %3$s where target.updated_at = $4',
    sync_table, columns, assignments) using owner, row_id, sync_row, sync_base;
  execute format('select to_jsonb(existing) - ''owner_id'' from public.%I existing where owner_id = $1 and id = $2',
    sync_table) into winner using owner, row_id;
  return winner;
end;
$$;

revoke all on function public.apply_sync_row(uuid, text, jsonb, timestamptz) from public, anon;
grant execute on function public.apply_sync_row(uuid, text, jsonb, timestamptz) to authenticated;

-- Deletes the caller's synced rows (by cascade) and their auth user. It takes no arguments:
-- the only account it can act on is auth.uid(), so one user cannot delete another.
create function public.delete_account() returns void
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := auth.uid();
begin
  if owner is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;
  delete from auth.users where id = owner;
end;
$$;

revoke all on function public.delete_account() from public, anon;
grant execute on function public.delete_account() to authenticated;
