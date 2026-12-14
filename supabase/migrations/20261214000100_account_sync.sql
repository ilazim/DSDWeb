create table public.profiles (
  owner_id uuid not null references auth.users(id) on delete cascade,
  id uuid not null,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  display_name text not null,
  primary key (owner_id, id)
);

create table public.radio_profiles (
  like public.profiles including defaults,
  name text not null,
  input text not null check (input in ('wav', 'iq', 'microphone', 'rtl-sdr')),
  frequency_hz integer check (frequency_hz >= 100000),
  gain_db integer check (gain_db between 1 and 49),
  ppm integer not null check (ppm between -300 and 300),
  bias_tee boolean not null,
  decode_mode text not null check (decode_mode in ('auto', 'p25-phase1', 'dmr'))
);
alter table public.radio_profiles drop column display_name;

create table public.channel_maps (
  like public.radio_profiles including defaults,
  entries jsonb not null check (jsonb_typeof(entries) = 'array')
);
alter table public.channel_maps drop column input, drop column frequency_hz, drop column gain_db,
  drop column ppm, drop column bias_tee, drop column decode_mode;

create table public.systems (
  like public.channel_maps including defaults,
  protocol text not null check (protocol in ('p25', 'dmr', 'nxdn', 'edacs')),
  control_channels integer[] not null,
  channel_map_id uuid,
  trunking boolean not null
);
alter table public.systems drop column entries;

create table public.talkgroup_lists (like public.channel_maps including defaults);
alter table public.talkgroup_lists drop column entries;

create table public.talkgroup_rows (
  like public.talkgroup_lists including defaults,
  list_id uuid not null,
  position integer not null check (position >= 0),
  selector text not null,
  mode text not null,
  tags text not null,
  priority integer not null check (priority between 0 and 100),
  preempt boolean not null,
  audio boolean not null,
  record boolean not null,
  stream boolean not null
);

create table public.settings (
  like public.profiles including defaults,
  theme text not null check (theme in ('system', 'light', 'dark')),
  volume double precision not null check (volume between 0 and 1),
  muted boolean not null,
  polarity_inverted boolean not null
);
alter table public.settings drop column display_name;

-- Explicit client timestamps represent when offline edits occurred. Normal SQL updates
-- that leave the timestamp alone receive a fresh timestamp instead.
create function public.set_sync_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.updated_at = old.updated_at then
    new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 millisecond');
  end if;
  new.updated_at := date_trunc('milliseconds', new.updated_at);
  return new;
end;
$$;

do $$
declare
  table_name text;
begin
  foreach table_name in array array['profiles', 'radio_profiles', 'systems', 'channel_maps',
                                    'talkgroup_lists', 'talkgroup_rows', 'settings'] loop
    if table_name <> 'profiles' then
      execute format('alter table public.%I add primary key (owner_id, id),
        add foreign key (owner_id) references auth.users(id) on delete cascade', table_name);
    end if;
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from public, anon, authenticated', table_name);
    execute format('grant select, insert, update on public.%I to authenticated', table_name);
    execute format('create policy owner_rows on public.%I for all to authenticated
      using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()))', table_name);
    execute format('create trigger set_updated_at before insert or update on public.%I
      for each row execute function public.set_sync_updated_at()', table_name);
  end loop;
end;
$$;

-- References are account-scoped. Sync can receive dependent rows before parents;
-- consumers resolve references within the same owner and hide deleted parents.
create index talkgroup_rows_by_list on public.talkgroup_rows (owner_id, list_id, position);

-- Atomic compare-and-write: a delayed upload cannot replace a newer database row.
-- The caller's JWT supplies ownership. RLS also applies inside this invoker function.
create function public.apply_sync_row(sync_owner uuid, sync_table text, sync_row jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  owner uuid := auth.uid();
  row_id uuid := (sync_row ->> 'id')::uuid;
  columns text;
  assignments text;
  winner jsonb;
begin
  if owner is null or owner is distinct from sync_owner then
    raise exception 'Sync account does not match the session' using errcode = '42501';
  end if;
  if sync_table is null or sync_table not in ('profiles', 'radio_profiles', 'systems', 'channel_maps',
                                               'talkgroup_lists', 'talkgroup_rows', 'settings') then
    raise exception 'Unknown sync table' using errcode = '22023';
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

  sync_row := sync_row || jsonb_build_object('updated_at', date_trunc('milliseconds', (sync_row ->> 'updated_at')::timestamptz));
  execute format('insert into public.%1$I as target (owner_id, id, %2$s)
    select $1, $2, %2$s from jsonb_populate_record(null::public.%1$I, $3)
    on conflict (owner_id, id) do update set %3$s where excluded.updated_at > target.updated_at',
    sync_table, columns, assignments) using owner, row_id, sync_row;
  execute format('select to_jsonb(existing) - ''owner_id'' from public.%I existing where owner_id = $1 and id = $2',
    sync_table) into winner using owner, row_id;
  return winner;
end;
$$;

revoke all on function public.apply_sync_row(uuid, text, jsonb) from public, anon;
grant execute on function public.apply_sync_row(uuid, text, jsonb) to authenticated;
