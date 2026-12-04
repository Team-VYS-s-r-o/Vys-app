-- Živá docházka pro trenéry (4. 12. 2026): co načte kolega na stejné lekci, se
-- ostatním trenérům v appce ukáže hned (Supabase Realtime; RLS „child_attendance
-- coach access" pustí jen staff vlastní organizace). Publikace supabase_realtime
-- byla do té doby prázdná, takže žádné postgres_changes nechodily.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'child_attendance_records'
  ) then
    alter publication supabase_realtime add table public.child_attendance_records;
  end if;
end $$;
