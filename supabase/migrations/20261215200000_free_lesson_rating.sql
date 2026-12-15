-- Hodnocení první lekce zdarma od rodiče nebo účastníka (15. 12. 2026).
--
-- David: „když naskenují první lekci zdarma, budou mít celý den na to dát hodnocení 1 až 10 bodů a dobrovolný
-- komentář, to pak uvidí admin, koordinátor i trenér.“ QR není přiřazené ke kroužku, proto hodnocení dostane trenér,
-- který ho načetl, a všichni, kdo na tom místě učí (used_location).
--
-- Leží přímo u vstupenky: jedna první lekce = jedno hodnocení. S training_ratings se nemíchá, tam hodnotí trenér
-- vlastní trénink a má za to odměnu. Čte a zapisuje jen server (tabulka má RLS bez politik).

alter table public.free_lesson_claims
  add column if not exists rating smallint,
  add column if not exists rating_comment text,
  add column if not exists rated_at timestamptz,
  add column if not exists rated_by text references public.app_profiles(id) on delete set null;

alter table public.free_lesson_claims drop constraint if exists free_lesson_claims_rating_check;
alter table public.free_lesson_claims add constraint free_lesson_claims_rating_check check (
  case when rating is null
    then rating_comment is null and rated_at is null
    else rating between 1 and 10 and rated_at is not null and status = 'used' and char_length(coalesce(rating_comment, '')) <= 500
  end
);

create index if not exists free_lesson_claims_rated_idx on public.free_lesson_claims (org_id, rated_at desc) where rating is not null;

comment on column public.free_lesson_claims.rating is 'Hodnocení první lekce 1–10 od rodiče nebo účastníka, jen do 24 hodin od used_at (hlídá server)';
comment on column public.free_lesson_claims.rating_comment is 'Dobrovolný komentář k hodnocení, nejvýš 500 znaků. Smaže se se záznamem dítěte.';
comment on column public.free_lesson_claims.rated_by is 'Účet, který hodnotil (rodič, nebo účastník sám)';

-- Vstupenka po smazaném dítěti zůstává, aby nedostalo druhou první lekci. Co k ní rodič napsal, zůstat nesmí.
create or replace function public.teamvys_forget_free_lesson_comment()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  update public.free_lesson_claims set rating_comment = null
  where participant_id = old.id and rating_comment is not null;
  return null;
end;
$$;

revoke all on function public.teamvys_forget_free_lesson_comment() from public, anon, authenticated;

drop trigger if exists teamvys_free_lesson_comment_forget on public.participants;
create trigger teamvys_free_lesson_comment_forget
  after delete on public.participants
  for each row execute function public.teamvys_forget_free_lesson_comment();
