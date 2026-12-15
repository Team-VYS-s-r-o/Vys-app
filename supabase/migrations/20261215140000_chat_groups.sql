-- Chat: skupiny podle místa tréninku (15. 12. 2026).
--
-- David: „skupiny, které se vytvoří automaticky, bude to jako na WhatsAppu, podle místa
-- tréninku. Trenér uvidí jen svoje, admin všechny a rodič taky svoje.“
--
-- Nový druh konverzace kind = 'group': jedno místo kroužku v jednom klubu (place je tentýž text
-- jako products.place a participants.active_course, „Vyškov · ZŠ Purkyňova“). Kdo do skupiny
-- patří, se nikde nenastavuje: server to pokaždé spočítá z registru a kroužků (rodiče dětí, které
-- tam chodí, schválení trenéři místa a správci klubu). chat_group_members je jen otisk toho
-- výpočtu pro počet nepřečtených, ztlumení a pro RLS (živé doručení). Srovnává se při načtení
-- seznamu a před každou novou zprávou, takže kdo odešel, novou zprávu už nikdy neuvidí.
--
-- Server nasazený před touhle migrací druh 'group' nikde nečte ani nezakládá, pořadí
-- migrace → server je tedy bezpečné.

alter table public.chat_conversations
  add column if not exists place text,
  add column if not exists last_sender_id text,
  add column if not exists last_sender_name text;

alter table public.chat_conversations drop constraint if exists chat_conversations_kind_check;
alter table public.chat_conversations add constraint chat_conversations_kind_check
  check (kind in ('coach', 'support', 'coach_support', 'group'));

-- Bez rodiče je konverzace trenéra s podporou a skupina.
alter table public.chat_conversations drop constraint if exists chat_conversations_parent_check;
alter table public.chat_conversations add constraint chat_conversations_parent_check
  check ((kind in ('coach_support', 'group')) = (parent_profile_id is null));

-- Místo má jen skupina, a ta je zase bez jednoho určitého trenéra.
alter table public.chat_conversations drop constraint if exists chat_conversations_place_check;
alter table public.chat_conversations add constraint chat_conversations_place_check
  check (case when kind = 'group' then btrim(coalesce(place, '')) <> '' and coach_profile_id is null else place is null end);

-- Bez podmínky, aby šlo skupinu založit přes „on conflict (org_id, place)“. Ostatní druhy mají
-- place NULL a ty se navzájem nevylučují.
create unique index if not exists chat_conversations_place_uniq on public.chat_conversations (org_id, place);

comment on column public.chat_conversations.kind is
  'coach = rodič + trenér, support = rodič + podpora klubu, coach_support = trenér + podpora klubu, group = skupina místa tréninku';
comment on column public.chat_conversations.place is 'Jen skupina: místo kroužku, stejný text jako products.place';
comment on column public.chat_conversations.last_sender_name is 'Jen skupina: kdo napsal poslední zprávu (NULL = byla smazaná)';

create table if not exists public.chat_group_members (
  conversation_id uuid not null references public.chat_conversations(id) on delete cascade,
  profile_id text not null references public.app_profiles(id) on delete cascade,
  role text not null check (role in ('parent', 'coach', 'admin')),
  unread integer not null default 0 check (unread >= 0),
  muted boolean,
  primary key (conversation_id, profile_id)
);
create index if not exists chat_group_members_profile_idx on public.chat_group_members (profile_id);
comment on table public.chat_group_members is
  'Otisk členství ve skupinách chatu. Kdo do skupiny patří, počítá server z registru a kroužků, tady se nic nenastavuje.';
comment on column public.chat_group_members.muted is
  'Ztlumeno = necinká a nepočítá se do kuličky. NULL = výchozí: správce klubu ztlumeno, ostatní ne.';

-- Řádek vzniká, až když se účet ozve z appky, která skupiny umí. Rodiči se starší verzí
-- (neumí skupinu ztlumit) proto necinkají zprávy ostatních rodičů, jen zprávy trenéra a klubu.
create table if not exists public.chat_profile_settings (
  profile_id text primary key references public.app_profiles(id) on delete cascade,
  groups_since timestamptz not null default now(),
  hidden_profile_ids text[] not null default '{}'
);
comment on table public.chat_profile_settings is 'Nastavení chatu jednoho účtu. Čte a zapisuje jen server.';
comment on column public.chat_profile_settings.hidden_profile_ids is 'Rodiče, které si tenhle rodič ve skupinách zablokoval';

alter table public.chat_messages
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by text references public.app_profiles(id) on delete set null;

alter table public.chat_group_members enable row level security;
alter table public.chat_profile_settings enable row level security;
revoke all on public.chat_group_members from anon, authenticated;
revoke all on public.chat_profile_settings from anon, authenticated;
grant select on public.chat_group_members to authenticated;
grant all on public.chat_group_members to service_role;
grant all on public.chat_profile_settings to service_role;

-- Každý vidí jen svoje členství (potřebuje ho politika konverzací níž), seznam ostatních ne.
drop policy if exists "chat group members read own" on public.chat_group_members;
create policy "chat group members read own" on public.chat_group_members
  for select to authenticated
  using (profile_id = auth.uid()::text);

-- Nová je větev se skupinou. Správce klubu vidí všechny skupiny svého klubu už podle té poslední.
alter policy "chat conversations read" on public.chat_conversations
  using (
    parent_profile_id = auth.uid()::text
    or (
      kind in ('coach', 'coach_support')
      and coach_profile_id = auth.uid()::text
      and public.teamvys_is_approved_coach(auth.uid()::text)
    )
    or (
      kind = 'group'
      and exists (
        select 1 from public.chat_group_members m
        where m.conversation_id = chat_conversations.id
          and m.profile_id = auth.uid()::text
          and (
            m.role = 'parent'
            or (m.role = 'coach' and public.teamvys_is_approved_coach(auth.uid()::text))
          )
      )
    )
    or (
      public.teamvys_app_role() = 'admin'
      and exists (
        select 1 from public.organization_members m
        where m.profile_id = auth.uid()::text
          and m.org_id = chat_conversations.org_id
          and m.role = 'admin'
      )
    )
  );

-- Srovná členství jednoho účtu se skupinami, do kterých právě patří, a vrátí je
-- i s nepřečtenými. Volá server při načtení seznamu.
create or replace function public.teamvys_chat_sync_my_groups(
  p_profile_id text,
  p_role text,
  p_conversation_ids uuid[]
) returns setof public.chat_group_members
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  delete from public.chat_group_members m
  where m.profile_id = p_profile_id
    and not (m.conversation_id = any(p_conversation_ids));

  insert into public.chat_group_members as m (conversation_id, profile_id, role)
  select c.id, p_profile_id, p_role
  from public.chat_conversations c
  where c.id = any(p_conversation_ids) and c.kind = 'group'
  on conflict (conversation_id, profile_id) do update
    set role = excluded.role
    where m.role <> excluded.role;

  return query
    select m.* from public.chat_group_members m where m.profile_id = p_profile_id;
end;
$$;

-- Zpráva do skupiny. p_members = všichni, kdo do ní teď patří: [{ "id", "role", "quiet" }],
-- quiet = nepřičítat nepřečtenou (odesílatele si zablokoval).
create or replace function public.teamvys_chat_post_group_message(
  p_conversation_id uuid,
  p_sender_id text,
  p_sender_role text,
  p_sender_name text,
  p_body text,
  p_members jsonb
) returns public.chat_messages
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_conversation public.chat_conversations;
  v_message public.chat_messages;
  v_body text := btrim(coalesce(p_body, ''));
begin
  if p_sender_role not in ('parent', 'coach', 'admin') then
    raise exception 'Neznámá role odesílatele.';
  end if;

  -- „no key“: cizí klíč z chat_group_members si bere jen KEY SHARE, takže se zpráva a zrovna
  -- běžící srovnání členství nemůžou zablokovat navzájem.
  select * into v_conversation
  from public.chat_conversations c
  where c.id = p_conversation_id and c.kind = 'group'
  for no key update;
  if not found then
    raise exception 'Skupina nebyla nalezena.';
  end if;

  delete from public.chat_group_members m
  where m.conversation_id = v_conversation.id
    and not exists (
      select 1 from jsonb_to_recordset(p_members) as x(id text) where x.id = m.profile_id
    );

  insert into public.chat_messages (conversation_id, org_id, sender_profile_id, sender_role, sender_name, body)
  values (v_conversation.id, v_conversation.org_id, p_sender_id, p_sender_role, coalesce(p_sender_name, ''), v_body)
  returning * into v_message;

  insert into public.chat_group_members as m (conversation_id, profile_id, role, unread)
  select distinct on (x.id)
    v_conversation.id, x.id, x.role,
    case when x.id = p_sender_id or coalesce(x.quiet, false) then 0 else 1 end
  from jsonb_to_recordset(p_members) as x(id text, role text, quiet boolean)
  where exists (select 1 from public.app_profiles p where p.id = x.id)
  order by x.id
  on conflict (conversation_id, profile_id) do update
    set role = excluded.role,
        unread = case when m.profile_id = p_sender_id then 0 else m.unread + excluded.unread end;

  update public.chat_conversations c
  set last_message_at = v_message.created_at,
      last_message_preview = left(regexp_replace(v_body, '\s+', ' ', 'g'), 140),
      last_sender_role = p_sender_role,
      last_sender_id = p_sender_id,
      last_sender_name = coalesce(p_sender_name, '')
  where c.id = v_conversation.id;

  return v_message;
end;
$$;

-- Smazání zprávy ze skupiny: text zmizí úplně, na jeho místě zůstane poznámka. Konverzace se
-- změní pokaždé (i když zpráva nebyla poslední), aby se otevřená okna hned překreslila.
create or replace function public.teamvys_chat_delete_message(
  p_message_id uuid,
  p_deleted_by text
) returns public.chat_messages
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_message public.chat_messages;
begin
  update public.chat_messages m
  set body = 'Zpráva byla smazána.', deleted_at = now(), deleted_by = p_deleted_by
  where m.id = p_message_id
    and m.deleted_at is null
    and exists (select 1 from public.chat_conversations c where c.id = m.conversation_id and c.kind = 'group')
  returning * into v_message;
  if not found then
    raise exception 'Zpráva už je smazaná.';
  end if;

  update public.chat_conversations c
  set last_message_preview = case when c.last_message_at = v_message.created_at then v_message.body else c.last_message_preview end,
      last_sender_name = case when c.last_message_at = v_message.created_at then null else c.last_sender_name end
  where c.id = v_message.conversation_id;

  return v_message;
end;
$$;

revoke all on function public.teamvys_chat_sync_my_groups(text, text, uuid[]) from public, anon, authenticated;
revoke all on function public.teamvys_chat_post_group_message(uuid, text, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.teamvys_chat_delete_message(uuid, text) from public, anon, authenticated;
grant execute on function public.teamvys_chat_sync_my_groups(text, text, uuid[]) to service_role;
grant execute on function public.teamvys_chat_post_group_message(uuid, text, text, text, text, jsonb) to service_role;
grant execute on function public.teamvys_chat_delete_message(uuid, text) to service_role;
