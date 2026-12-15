-- Chat: doba uchování 12 měsíců a smazání účtu (15. 12. 2026).
--
-- David 15. 12. 2026 schválil: zprávy v chatu se uchovávají 12 měsíců od odeslání, pak se samy
-- smažou. Slibují to zásady ochrany osobních údajů (aplikacevys.cz i teamvys.cz) a zpracovatelská
-- smlouva, takže dobu měnit jen zároveň s nimi.
--
-- 1) teamvys_chat_purge_old(): spouští ji jednou denně server (/api/cron/chat-retention).
-- 2) Trigger na app_profiles: po zrušení účtu zmizí text i jméno u zpráv, které člověk napsal do
--    skupin. Soukromé konverzace rodiče maže už cizí klíč (on delete cascade).

create or replace function public.teamvys_chat_purge_old()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cutoff timestamptz := now() - interval '12 months';
  v_conversations integer;
  v_messages integer;
begin
  -- Soukromá konverzace, ve které rok nikdo nenapsal, zmizí celá i se jmény.
  delete from public.chat_conversations c
  where c.kind <> 'group' and coalesce(c.last_message_at, c.created_at) < v_cutoff;
  get diagnostics v_conversations = row_count;

  -- Skupina zůstává (patří místu a drží ztlumení), zmizí z ní jen náhled poslední zprávy.
  update public.chat_conversations c
  set last_message_at = null, last_message_preview = null, last_sender_role = null, last_sender_id = null, last_sender_name = null
  where c.kind = 'group' and c.last_message_at < v_cutoff;

  delete from public.chat_messages m where m.created_at < v_cutoff;
  get diagnostics v_messages = row_count;

  return jsonb_build_object('cutoff', v_cutoff, 'messages', v_messages, 'conversations', v_conversations);
end;
$$;

revoke all on function public.teamvys_chat_purge_old() from public, anon, authenticated;
grant execute on function public.teamvys_chat_purge_old() to service_role;

create index if not exists chat_messages_created_idx on public.chat_messages (created_at);

create or replace function public.teamvys_chat_forget_profile()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.chat_messages m
  set body = 'Zpráva byla smazána.', sender_name = '', deleted_at = coalesce(m.deleted_at, now())
  where m.sender_profile_id = old.id
    and exists (select 1 from public.chat_conversations c where c.id = m.conversation_id and c.kind = 'group');

  update public.chat_conversations c
  set last_message_preview = 'Zpráva byla smazána.', last_sender_id = null, last_sender_name = null
  where c.kind = 'group' and c.last_sender_id = old.id;

  update public.chat_profile_settings s
  set hidden_profile_ids = array_remove(s.hidden_profile_ids, old.id)
  where old.id = any (s.hidden_profile_ids);

  return old;
end;
$$;

revoke all on function public.teamvys_chat_forget_profile() from public, anon, authenticated;

drop trigger if exists trg_teamvys_chat_forget_profile on public.app_profiles;
create trigger trg_teamvys_chat_forget_profile
  before delete on public.app_profiles
  for each row execute function public.teamvys_chat_forget_profile();
