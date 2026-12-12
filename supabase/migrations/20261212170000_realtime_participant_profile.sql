-- Aréna účastníka se po potvrzení triku neobnovila, dokud se appka nevypnula a nezapnula.
-- hooks/use-participant-profile.ts poslouchá změny v `participants` a nové řádky
-- v `coach_manual_trick_awards`, ale ani jedna tabulka nebyla v publikaci supabase_realtime
-- (byla tam jen child_attendance_records), takže žádná zpráva nikdy nepřišla.
-- Realtime u postgres_changes respektuje RLS: účastník dostane jen svůj řádek a svá ocenění.
-- Na tyhle dvě tabulky se nikdo jiný nepřihlašuje (ověřeno v appce i v adminu).

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'participants') then
    alter publication supabase_realtime add table public.participants;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'coach_manual_trick_awards') then
    alter publication supabase_realtime add table public.coach_manual_trick_awards;
  end if;
end $$;
