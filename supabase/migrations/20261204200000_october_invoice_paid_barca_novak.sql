-- Lukáš Barca a Pavel Novák (oba fakturují) dostali říjen 2026 zaplacený fakturou,
-- ne převodem z adminu → jejich říjnové záznamy docházky označit jako vyplacené
-- v říjnu, aby je admin ani server nenabízely k výplatě podruhé (David, 4. 12. 2026).
-- Barca: 14 záznamů = 7 000 Kč, Novák: 4 záznamy = 2 000 Kč. Měsíc tréninku stejně
-- jako trainingMonthKey() v server.js (date_text „d. m. yyyy", jinak created_at).
update public.coach_attendance_records
set paid_period_key = '2026-10'
where coach_id in ('6a3d780a-07e7-4c0c-9ae0-aff5bcde2620', 'e28d6247-e97b-4ee6-b74c-1ce6be0e00e2')
  and paid_period_key is null
  and coalesce(
    (select r[3] || '-' || lpad(r[2], 2, '0')
       from regexp_matches(regexp_replace(coalesce(date_text, ''), '[[:space:]  ]+', ' ', 'g'), '(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})') as r
      limit 1),
    to_char(created_at at time zone 'UTC', 'YYYY-MM')
  ) = '2026-10';
