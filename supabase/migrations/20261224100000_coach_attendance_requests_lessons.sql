-- Zapomenutá docházka (David 24. 12. 2026): trenér ji smí poslat jen za den, kdy měl v rozvrhu trénink,
-- a zpráva nese i místo. Po vyřízení dostane zprávu od podpory a e-mail.
--
-- requested_lessons = tréninky z rozvrhu, které trenér poslal: [{ "key", "place", "time", "hours" }].
--                     Starší žádosti (jen den) mají prázdné pole.
-- notified_at       = kdy trenér dostal zprávu od podpory, jak to dopadlo. Appka pak stav pod žádostí neopakuje.

alter table public.coach_attendance_requests
  add column if not exists requested_lessons jsonb not null default '[]'::jsonb,
  add column if not exists notified_at timestamptz;
