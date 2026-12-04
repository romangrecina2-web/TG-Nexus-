-- Supabase migration: 20261204012359_secure_and_index_tg_nexus_relational_storage_v1
-- Reconstructed from the applied migration ledger in tg-nexus-prod.

-- Explicitly permit only the trusted server role through RLS.
-- anon/authenticated still have no table grants and no policies.
do $$
declare
  r record;
  policy_name text;
begin
  for r in
    select tablename
    from pg_tables
    where schemaname = 'public'
      and tablename like 'tn\_%' escape '\'
  loop
    policy_name := 'tn_server_role_access';
    if not exists (
      select 1
      from pg_policies
      where schemaname = 'public'
        and tablename = r.tablename
        and policyname = policy_name
    ) then
      execute format(
        'create policy %I on public.%I for all to service_role using (true) with check (true)',
        policy_name,
        r.tablename
      );
    end if;
  end loop;
end $$;

-- Cover every foreign key that is used for lookups or cascaded deletes.
create index if not exists tn_messages_reply_to_idx
  on public.tn_messages (reply_to_message_id)
  where reply_to_message_id is not null;

create index if not exists tn_stored_files_chat_idx
  on public.tn_stored_files (chat_id)
  where chat_id is not null;

create index if not exists tn_stored_files_message_idx
  on public.tn_stored_files (message_id)
  where message_id is not null;

create index if not exists tn_telegram_topics_internal_chat_idx
  on public.tn_telegram_topics (internal_chat_id)
  where internal_chat_id is not null;

create index if not exists tn_user_settings_active_chat_idx
  on public.tn_user_settings (active_chat_id)
  where active_chat_id is not null;
