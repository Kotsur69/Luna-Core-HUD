-- One push per user at a time, so rows become visible in the order of `rev`.
-- `rev` is taken from a sequence while the push runs, but a row is visible
-- only when its push commits. With two devices pushing at once, rev 11 could
-- commit before rev 10: a device pulling in between moved its cursor to 11
-- and never saw row 10. The lock is held until the commit, so the next push
-- of the same user takes its revs only after this one is visible.
-- Same body as 20261111120000_memory_scope.sql, plus the lock.
create or replace function public.push_units(p_scope text, p_machine text, p_units jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_scope not in ('life', 'todos', 'config', 'memory') then
    raise exception 'bad scope';
  end if;
  if jsonb_typeof(p_units) <> 'array' or jsonb_array_length(p_units) > 500 then
    raise exception 'units must be an array of at most 500';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('sync_units:' || (select auth.uid())::text, 0));

  insert into public.sync_units (scope, key, value, u, deleted_at, machine)
  select p_scope, x->>'k', x->'v', (x->>'u')::bigint, (x->>'d')::bigint, p_machine
  from jsonb_array_elements(p_units) x
  on conflict (user_id, scope, key) do update
    set value = excluded.value, u = excluded.u, deleted_at = excluded.deleted_at,
        machine = excluded.machine, rev = nextval('public.sync_rev')
    where excluded.u > public.sync_units.u;
end;
$$;
