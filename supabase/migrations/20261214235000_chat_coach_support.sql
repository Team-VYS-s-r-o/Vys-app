-- Chat: trenér ↔ podpora klubu (14. 12. 2026).
--
-- David chce chat rozdělený do záložek: správce Rodiče | Trenéři, rodič Podpora | Trenéři,
-- trenér Podpora | Rodiče. Trenér přitom podpoře klubu do té doby napsat nemohl.
--
-- Nový druh konverzace kind = 'coach_support': jeden trenér + podpora klubu (sdílí ji
-- všichni správci klubu, stejně jako 'support' s rodičem). Rodič v ní není, takže
-- parent_profile_id je prázdné a sloupce parent_unread / parent_read_at v ní patří
-- trenérovi (tomu, kdo klubu píše). Sloupce staff_* jsou správci klubu.
--
-- Server nasazený před touhle migrací nový druh nikde nečte ani nezakládá, pořadí
-- migrace → server je tedy bezpečné.

alter table public.chat_conversations alter column parent_profile_id drop not null;

alter table public.chat_conversations drop constraint if exists chat_conversations_kind_check;
alter table public.chat_conversations add constraint chat_conversations_kind_check
  check (kind in ('coach', 'support', 'coach_support'));

-- Bez rodiče smí být jen konverzace trenéra s podporou (a ta ho naopak nemá nikdy).
alter table public.chat_conversations drop constraint if exists chat_conversations_parent_check;
alter table public.chat_conversations add constraint chat_conversations_parent_check
  check ((kind = 'coach_support') = (parent_profile_id is null));

create unique index if not exists chat_conversations_coach_support_uniq
  on public.chat_conversations (org_id, coach_profile_id)
  where kind = 'coach_support' and coach_profile_id is not null;

comment on column public.chat_conversations.kind is
  'coach = rodič + trenér, support = rodič + podpora klubu, coach_support = trenér + podpora klubu';
comment on column public.chat_conversations.parent_unread is
  'Nepřečtené pro toho, kdo píše klubu nebo trenérovi: rodič, u coach_support trenér';
comment on column public.chat_conversations.parent_read_at is
  'Kdy četl naposledy rodič, u coach_support trenér';
comment on column public.chat_conversations.staff_unread is
  'Nepřečtené pro druhou stranu: trenér (coach), nebo správci klubu (support, coach_support)';
comment on column public.chat_conversations.staff_read_at is
  'Kdy četla naposledy druhá strana: trenér (coach), nebo správci klubu (support, coach_support)';

-- Trenér nově čte i svou konverzaci s podporou. Rodič a správce beze změny.
alter policy "chat conversations read" on public.chat_conversations
  using (
    parent_profile_id = auth.uid()::text
    or (
      kind in ('coach', 'coach_support')
      and coach_profile_id = auth.uid()::text
      and public.teamvys_is_approved_coach(auth.uid()::text)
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

-- Zpráva + posun konverzace v jedné transakci. Oproti původní verzi rozhoduje
-- o počítadlech strana, ne role: v konverzaci s podporou je „rodičem“ trenér.
create or replace function public.teamvys_chat_post_message(
  p_conversation_id uuid,
  p_sender_id text,
  p_sender_role text,
  p_sender_name text,
  p_body text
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
  v_from_member boolean;
begin
  if p_sender_role not in ('parent', 'coach', 'admin') then
    raise exception 'Neznámá role odesílatele.';
  end if;

  select * into v_conversation
  from public.chat_conversations c
  where c.id = p_conversation_id
  for update;
  if not found then
    raise exception 'Konverzace nebyla nalezena.';
  end if;
  if v_conversation.kind = 'coach_support' and p_sender_role = 'parent' then
    raise exception 'Rodič do konverzace trenéra s klubem nepatří.';
  end if;

  v_from_member := p_sender_role = 'parent' or (v_conversation.kind = 'coach_support' and p_sender_role = 'coach');

  insert into public.chat_messages (conversation_id, org_id, sender_profile_id, sender_role, sender_name, body)
  values (v_conversation.id, v_conversation.org_id, p_sender_id, p_sender_role, coalesce(p_sender_name, ''), v_body)
  returning * into v_message;

  update public.chat_conversations c
  set last_message_at = v_message.created_at,
      last_message_preview = left(regexp_replace(v_body, '\s+', ' ', 'g'), 140),
      last_sender_role = p_sender_role,
      parent_unread = case when v_from_member then 0 else c.parent_unread + 1 end,
      staff_unread = case when v_from_member then c.staff_unread + 1 else 0 end,
      parent_read_at = case when v_from_member then v_message.created_at else c.parent_read_at end,
      staff_read_at = case when v_from_member then c.staff_read_at else v_message.created_at end
  where c.id = v_conversation.id;

  return v_message;
end;
$$;

revoke all on function public.teamvys_chat_post_message(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.teamvys_chat_post_message(uuid, text, text, text, text) to service_role;
