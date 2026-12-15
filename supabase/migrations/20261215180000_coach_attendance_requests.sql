-- Zapomenutá docházka (David 15. 12. 2026).
--
-- Trenér se zapomněl zapsat: v appce vybere jen den a pošle. Správce klubu ji uvidí v Chatu
-- v záložce Docházka, koordinátor kraje v Trenérech, a jedním klepnutím zápis doplní. Kde a v kolik
-- trenér ten den trénoval, dohledá server z rozvrhu.
--
-- Čte i zapisuje jen server (service role): trenér si tím nesmí zapsat docházku sám a koordinátor
-- smí vidět jen trenéry svého kraje. Proto tabulka nemá žádnou politiku.

create table if not exists public.coach_attendance_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  coach_id text not null references public.coach_profiles(id) on delete cascade,
  lesson_date date not null,
  -- pending = čeká · recorded = docházka je doplněná · dismissed = nedoplní se
  status text not null default 'pending' check (status in ('pending', 'recorded', 'dismissed')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by text,
  resolved_by_name text,
  -- Co se podle žádosti zapsalo: [{ "place", "time", "hours" }]
  recorded_lessons jsonb not null default '[]'::jsonb
);

-- Na jeden den jen jedna čekající žádost, ať dvojí klepnutí neudělá dvě.
create unique index if not exists coach_attendance_requests_pending_day
  on public.coach_attendance_requests (coach_id, lesson_date) where status = 'pending';
create index if not exists coach_attendance_requests_org_idx
  on public.coach_attendance_requests (org_id, status, created_at desc);
create index if not exists coach_attendance_requests_coach_idx
  on public.coach_attendance_requests (coach_id, created_at desc);

alter table public.coach_attendance_requests enable row level security;
revoke all on public.coach_attendance_requests from public, anon, authenticated;
grant select, insert, update, delete on public.coach_attendance_requests to service_role;
