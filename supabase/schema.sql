-- GTD app: sync table. Run once in Supabase → SQL Editor. Safe to run again.
-- One table for every kind of shared record (tasks, projects, labels; later days, months for the Monthly Log).
create table if not exists public.records (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  store      text not null,                 -- 'tasks' | 'projects' | 'labels' | ...
  id         text not null,                 -- the record's id in the app
  data       jsonb not null,                -- the whole record as the app stores it
  updated_at timestamptz not null,          -- when it was last changed (newer wins)
  deleted_at timestamptz,                   -- set instead of deleting
  server_at  timestamptz not null default clock_timestamp(), -- when the server got it (devices ask "what's new since")
  primary key (user_id, store, id)
);
create index if not exists records_pull on public.records (user_id, server_at);

-- only the signed-in owner can read and write their own rows; nobody can hard-delete
alter table public.records enable row level security;
drop policy if exists "own rows: read" on public.records;
drop policy if exists "own rows: add" on public.records;
drop policy if exists "own rows: change" on public.records;
create policy "own rows: read" on public.records for select to authenticated using ((select auth.uid()) = user_id);
create policy "own rows: add" on public.records for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "own rows: change" on public.records for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.records from anon, authenticated;
grant select, insert, update on public.records to authenticated;

-- last write wins: an older change never overwrites a newer one; stamp the server time
create or replace function public.records_lww() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.updated_at < old.updated_at then
    return null;
  end if;
  new.server_at := clock_timestamp();
  return new;
end $$;
drop trigger if exists records_lww on public.records;
create trigger records_lww before insert or update on public.records for each row execute function public.records_lww();
