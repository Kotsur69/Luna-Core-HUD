-- Raise the per-unit size limit of sync_units from 16 KB to 256 KB.
-- A to-do card may hold a 20000-char title, details and original, 20
-- acceptance bullets of 1000 chars and 50 file paths (src/todorows.js caps):
-- with 2-byte Polish characters its JSON reaches about 176 KB, so the old
-- 16384-byte check refused real cards and, before the client-side split in
-- src/cloudsync.js, blocked the whole push of that PC.
-- The old check was declared without a name, so it is found by its definition.

do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.sync_units'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%pg_column_size(value)%'
  loop
    execute format('alter table public.sync_units drop constraint %I', c.conname);
  end loop;
end;
$$;

alter table public.sync_units
  add constraint sync_units_value_size_check check (pg_column_size(value) < 262144);
