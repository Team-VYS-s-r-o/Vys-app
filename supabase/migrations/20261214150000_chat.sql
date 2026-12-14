-- Chat (14. 12. 2026): rodič ↔ trenér svého dítěte a rodič ↔ podpora klubu (admin).
--
-- Dvě tabulky, obě s org_id (víc klubů v jedné DB):
--   chat_conversations  jedna konverzace = jeden rodič + jeden trenér (kind 'coach'),
--                       nebo jeden rodič + podpora klubu (kind 'support', sdílí ji
--                       všichni správci klubu).
--   chat_messages       zprávy konverzace.
--
-- Zápis dělá JEN server (service role): ověřuje, že trenér rodiči opravdu trénuje
-- dítě, hlídá vypnutý modul a posílá push. Klient má jen SELECT přes RLS:
--   rodič   své konverzace,
--   trenér  konverzace, kde je protistranou on (kind 'coach'),
--   admin   konverzace své organizace (podporu vyřizuje, rodič ↔ trenér jen čte).
--
-- Živé doručení: v publikaci supabase_realtime je jen chat_conversations. Každá
-- zpráva posune last_message_at, klient dostane UPDATE a zprávy si dočte přes API.

create table if not exists public.chat_conversations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  kind text not null check (kind in ('coach', 'support')),
  parent_profile_id text not null references public.app_profiles(id) on delete cascade,
  -- Po smazání trenéra zůstane rodiči historie (jméno je v coach_name), psát už nejde.
  coach_profile_id text references public.app_profiles(id) on delete set null,
  parent_name text not null default '',
  coach_name text,
  last_message_at timestamptz,
  last_message_preview text,
  last_sender_role text check (last_sender_role is null or last_sender_role in ('parent', 'coach', 'admin')),
  parent_unread integer not null default 0 check (parent_unread >= 0),
  -- Nepřečtené pro protistranu rodiče: trenér (kind 'coach') nebo správci klubu (kind 'support').
  staff_unread integer not null default 0 check (staff_unread >= 0),
  parent_read_at timestamptz,
  staff_read_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists chat_conversations_coach_uniq
  on public.chat_conversations (org_id, parent_profile_id, coach_profile_id)
  where kind = 'coach' and coach_profile_id is not null;
create unique index if not exists chat_conversations_support_uniq
  on public.chat_conversations (org_id, parent_profile_id)
  where kind = 'support';
create index if not exists chat_conversations_parent_idx on public.chat_conversations (parent_profile_id, last_message_at desc);
create index if not exists chat_conversations_coach_idx on public.chat_conversations (coach_profile_id, last_message_at desc) where coach_profile_id is not null;
create index if not exists chat_conversations_org_idx on public.chat_conversations (org_id, kind, last_message_at desc);

create table if not exists public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.chat_conversations(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  sender_profile_id text references public.app_profiles(id) on delete set null,
  sender_role text not null check (sender_role in ('parent', 'coach', 'admin')),
  sender_name text not null default '',
  body text not null check (char_length(btrim(body)) between 1 and 4000),
  created_at timestamptz not null default now()
);

create index if not exists chat_messages_conversation_idx on public.chat_messages (conversation_id, created_at);
create index if not exists chat_messages_sender_idx on public.chat_messages (sender_profile_id, created_at desc);

alter table public.chat_conversations enable row level security;
alter table public.chat_messages enable row level security;

revoke all on public.chat_conversations from anon, authenticated;
revoke all on public.chat_messages from anon, authenticated;
grant select on public.chat_conversations to authenticated;
grant select on public.chat_messages to authenticated;
grant all on public.chat_conversations to service_role;
grant all on public.chat_messages to service_role;

-- Admin musí být členem organizace konverzace (ne teamvys_org_match: ten pustí
-- nepřihlášeného i účet bez členství, viz past 11 v docs/app-architecture.md).
drop policy if exists "chat conversations read" on public.chat_conversations;
create policy "chat conversations read" on public.chat_conversations
  for select to authenticated
  using (
    parent_profile_id = auth.uid()::text
    or (
      kind = 'coach'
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

-- Zprávy vidí ten, kdo vidí jejich konverzaci (poddotaz běží pod RLS volajícího).
drop policy if exists "chat messages read" on public.chat_messages;
create policy "chat messages read" on public.chat_messages
  for select to authenticated
  using (
    exists (
      select 1 from public.chat_conversations c
      where c.id = chat_messages.conversation_id
    )
  );

-- Zpráva + posun konverzace v jedné transakci (počítadla nepřečtených nesmí
-- utéct, když píšou dva naráz). Volá jen server.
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

  insert into public.chat_messages (conversation_id, org_id, sender_profile_id, sender_role, sender_name, body)
  values (v_conversation.id, v_conversation.org_id, p_sender_id, p_sender_role, coalesce(p_sender_name, ''), v_body)
  returning * into v_message;

  update public.chat_conversations c
  set last_message_at = v_message.created_at,
      last_message_preview = left(regexp_replace(v_body, '\s+', ' ', 'g'), 140),
      last_sender_role = p_sender_role,
      parent_unread = case when p_sender_role = 'parent' then 0 else c.parent_unread + 1 end,
      staff_unread = case when p_sender_role = 'parent' then c.staff_unread + 1 else 0 end,
      parent_read_at = case when p_sender_role = 'parent' then v_message.created_at else c.parent_read_at end,
      staff_read_at = case when p_sender_role = 'parent' then c.staff_read_at else v_message.created_at end
  where c.id = v_conversation.id;

  return v_message;
end;
$$;

revoke all on function public.teamvys_chat_post_message(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.teamvys_chat_post_message(uuid, text, text, text, text) to service_role;

-- Živé doručení (RLS platí i tady: změnu dostane jen ten, kdo řádek smí číst).
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_conversations'
  ) then
    alter publication supabase_realtime add table public.chat_conversations;
  end if;
end $$;
