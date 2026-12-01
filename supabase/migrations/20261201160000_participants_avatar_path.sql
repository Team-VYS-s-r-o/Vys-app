-- Profilová fotka dítěte (rodič ji mění v aplikaci na kartě dítěte).
-- Ukládá se jen CESTA v soukromém úložišti `participant-docs`
-- (`<uid rodiče>/<id dítěte>/avatar-<čas>.jpg`), nikdy obrázek jako data: URL.
-- Čtení i zápis řeší stávající politiky: rodič vidí a mění jen svou složku a své děti,
-- trenéři a admin přes `teamvys_is_staff()`.
alter table public.participants add column if not exists avatar_path text;

comment on column public.participants.avatar_path is 'Cesta k profilové fotce v bucketu participant-docs (soukromý, čte se přes podepsaný odkaz).';
