-- Videonávody k adminu („Jak to funguje“ v hlavičce sekce): veřejný bucket jen pro čtení.
-- Videa ukazují výhradně ukázkový admin s vymyšlenými daty, proto můžou být veřejná.
-- Zapisuje se jen servisním klíčem (scripts/admin-navody/nahraj.mjs v repu aplikacevys.cz),
-- žádná policy pro zápis z prohlížeče tu záměrně není.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('admin-navody', 'admin-navody', true, 52428800, array['video/mp4', 'image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;
