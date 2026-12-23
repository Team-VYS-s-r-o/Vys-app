set local lock_timeout = '5s';

-- Dokument, který rodič doplní až po zaplacení (tábor: zdravotní dotazník, prohlášení k odchodu).
-- Platbu neblokuje (required zůstává false), ale v aplikaci po zaplacení svítí jako chybějící
-- a vstupenka na tábor bez něj neukáže QR. Starší verze aplikace ho berou jako nepovinný.
alter table public.document_slots
  add column if not exists required_after_payment boolean not null default false;

comment on column public.document_slots.required_after_payment is
  'Povinný dokument, který se doplňuje až po zaplacení. Platbu neblokuje; required má být false.';
