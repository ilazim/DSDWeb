-- Optional receiver allowlist for custom roles. The host validates the IDs and enforces control.session.
alter table public.remote_roles add column receivers text[] check (cardinality(receivers) <= 16);
