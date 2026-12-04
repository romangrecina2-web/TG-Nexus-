-- Supabase migration: 20261204012335_create_tg_nexus_relational_storage_v1
-- Reconstructed from the applied migration ledger in tg-nexus-prod.

-- TG Nexus relational storage v1.
-- This migration is additive: it does not read, alter, or delete the legacy
-- tg_nexus_state table and does not change the running bot.

create table if not exists public.tn_users (
  telegram_user_id bigint primary key check (telegram_user_id > 0),
  language text check (language is null or language in ('uk', 'en')),
  terms_accepted_version text,
  terms_accepted_at timestamptz,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.tn_chats (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete cascade,
  title varchar(100) not null default 'Chat',
  model varchar(256),
  model_explicit boolean not null default false,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (telegram_user_id, id)
);

create index if not exists tn_chats_user_updated_idx
  on public.tn_chats (telegram_user_id, updated_at desc);

create table if not exists public.tn_user_settings (
  telegram_user_id bigint primary key references public.tn_users(telegram_user_id) on delete cascade,
  api_provider_id varchar(64) not null default 'custom',
  api_base_url text,
  api_base_url_explicit boolean not null default false,
  api_protocol varchar(24) not null default 'openai'
    check (api_protocol in ('openai', 'anthropic', 'responses')),
  api_auth_type varchar(24) not null default 'bearer'
    check (api_auth_type in ('bearer', 'key', 'api-key', 'x-api-key')),
  models_endpoint_enabled boolean not null default true,
  default_model varchar(256),
  model_explicit boolean not null default false,
  active_chat_id uuid references public.tn_chats(id) on delete set null,
  reasoning_effort varchar(16) not null default 'auto'
    check (reasoning_effort in ('auto', 'minimal', 'low', 'medium', 'high', 'xhigh')),
  max_response_tokens integer not null default 1200
    check (max_response_tokens between 1 and 32000),
  request_timeout_seconds integer not null default 120
    check (request_timeout_seconds between 10 and 7200),
  internet_search_enabled boolean not null default false,
  sandbox_enabled boolean not null default false,
  sandbox_internet_enabled boolean not null default false,
  multi_agent_enabled boolean not null default false,
  agent_count integer not null default 1 check (agent_count between 1 and 20),
  sandbox_timeout_seconds integer not null default 60
    check (sandbox_timeout_seconds between 1 and 7200),
  system_prompt_ciphertext bytea,
  system_prompt_nonce bytea,
  system_prompt_auth_tag bytea,
  system_prompt_key_version smallint,
  extra_settings jsonb not null default '{}'::jsonb
    check (jsonb_typeof(extra_settings) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (system_prompt_ciphertext is null and system_prompt_nonce is null
      and system_prompt_auth_tag is null and system_prompt_key_version is null)
    or
    (system_prompt_ciphertext is not null and system_prompt_nonce is not null
      and octet_length(system_prompt_nonce) = 12
      and system_prompt_auth_tag is not null
      and octet_length(system_prompt_auth_tag) = 16
      and system_prompt_key_version > 0)
  )
);

create table if not exists public.tn_provider_credentials (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete cascade,
  provider_id varchar(64) not null,
  secret_ciphertext bytea not null,
  secret_nonce bytea not null check (octet_length(secret_nonce) = 12),
  secret_auth_tag bytea not null check (octet_length(secret_auth_tag) = 16),
  crypto_key_version smallint not null check (crypto_key_version > 0),
  key_hint varchar(24),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (telegram_user_id, provider_id)
);

create table if not exists public.tn_messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.tn_chats(id) on delete cascade,
  role varchar(24) not null check (role in ('system', 'developer', 'user', 'assistant', 'tool')),
  content_ciphertext bytea not null,
  content_nonce bytea not null check (octet_length(content_nonce) = 12),
  content_auth_tag bytea not null check (octet_length(content_auth_tag) = 16),
  crypto_key_version smallint not null check (crypto_key_version > 0),
  legacy_message_id text,
  model varchar(256),
  request_id uuid,
  reply_to_message_id uuid references public.tn_messages(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists tn_messages_chat_created_idx
  on public.tn_messages (chat_id, created_at, id);
create index if not exists tn_messages_request_idx
  on public.tn_messages (request_id) where request_id is not null;

create table if not exists public.tn_message_attachments (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.tn_messages(id) on delete cascade,
  attachment_kind varchar(24) not null
    check (attachment_kind in ('image', 'document', 'audio', 'video', 'file', 'other')),
  telegram_file_id text,
  storage_bucket text,
  storage_path text,
  file_name varchar(255),
  mime_type varchar(160),
  size_bytes bigint check (size_bytes is null or size_bytes >= 0),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  check (
    (storage_bucket is null and storage_path is null)
    or
    (storage_bucket is not null and storage_path is not null)
  )
);

create index if not exists tn_message_attachments_message_idx
  on public.tn_message_attachments (message_id);

create table if not exists public.tn_telegram_topics (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete cascade,
  topic_kind varchar(16) not null check (topic_kind in ('welcome', 'settings', 'chat')),
  internal_chat_id uuid references public.tn_chats(id) on delete cascade,
  telegram_forum_chat_id bigint not null,
  message_thread_id bigint not null check (message_thread_id > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (topic_kind = 'chat' and internal_chat_id is not null)
    or
    (topic_kind in ('welcome', 'settings') and internal_chat_id is null)
  )
);

create unique index if not exists tn_telegram_topics_singleton_uq
  on public.tn_telegram_topics (telegram_user_id, topic_kind)
  where topic_kind in ('welcome', 'settings');
create unique index if not exists tn_telegram_topics_chat_uq
  on public.tn_telegram_topics (telegram_user_id, internal_chat_id)
  where topic_kind = 'chat';

-- Incoming Telegram updates are persisted individually. Payloads remain
-- encrypted at application level; status and routing data stay queryable.
create table if not exists public.tn_telegram_updates (
  telegram_update_id bigint primary key check (telegram_update_id >= 0),
  telegram_user_id bigint,
  processing_key varchar(96) not null,
  payload_ciphertext bytea not null,
  payload_nonce bytea not null check (octet_length(payload_nonce) = 12),
  payload_auth_tag bytea not null check (octet_length(payload_auth_tag) = 16),
  crypto_key_version smallint not null check (crypto_key_version > 0),
  status varchar(16) not null default 'queued'
    check (status in ('queued', 'processing', 'completed', 'dead_letter')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  locked_at timestamptz,
  locked_by varchar(128),
  last_error_code integer,
  last_error_name varchar(96),
  last_error_at timestamptz,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  dead_lettered_at timestamptz,
  check (
    (status = 'processing' and locked_at is not null and locked_by is not null)
    or status <> 'processing'
  )
);

create index if not exists tn_telegram_updates_ready_idx
  on public.tn_telegram_updates (next_attempt_at, created_at)
  where status = 'queued';
create index if not exists tn_telegram_updates_user_created_idx
  on public.tn_telegram_updates (telegram_user_id, created_at desc);
create unique index if not exists tn_telegram_updates_one_processing_per_key_uq
  on public.tn_telegram_updates (processing_key)
  where status = 'processing';

-- Outgoing Telegram messages are separate rows, not nested arrays on updates.
-- The complete message envelope is encrypted because it can contain AI output.
create table if not exists public.tn_telegram_outbox (
  id bigint generated by default as identity primary key,
  telegram_update_id bigint not null references public.tn_telegram_updates(telegram_update_id) on delete cascade,
  sequence_no integer not null check (sequence_no >= 0),
  message_kind varchar(24) not null check (message_kind in ('message', 'document', 'rich_message')),
  payload_ciphertext bytea not null,
  payload_nonce bytea not null check (octet_length(payload_nonce) = 12),
  payload_auth_tag bytea not null check (octet_length(payload_auth_tag) = 16),
  crypto_key_version smallint not null check (crypto_key_version > 0),
  status varchar(16) not null default 'pending'
    check (status in ('pending', 'delivered', 'discarded')),
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  discarded_at timestamptz,
  last_error text,
  unique (telegram_update_id, sequence_no)
);

create index if not exists tn_telegram_outbox_pending_idx
  on public.tn_telegram_outbox (created_at, id) where status = 'pending';

create table if not exists public.tn_user_pending_actions (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete cascade,
  action_key varchar(64) not null,
  action_data jsonb not null default '{}'::jsonb
    check (jsonb_typeof(action_data) = 'object'),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (telegram_user_id, action_key)
);

create index if not exists tn_user_pending_actions_expiry_idx
  on public.tn_user_pending_actions (expires_at) where expires_at is not null;

create table if not exists public.tn_user_pro_status (
  telegram_user_id bigint primary key references public.tn_users(telegram_user_id) on delete cascade,
  expires_at timestamptz not null default to_timestamp(0),
  trial_started_at timestamptz,
  trial_expires_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.tn_payments (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete restrict,
  invoice_payload varchar(128) not null unique,
  amount_stars integer not null check (amount_stars > 0 and amount_stars <= 100000),
  currency varchar(8) not null default 'XTR' check (currency = 'XTR'),
  duration_days integer not null check (duration_days between 1 and 365),
  status varchar(20) not null default 'pending'
    check (status in ('pending', 'paid', 'refund_pending', 'refunded', 'failed')),
  telegram_payment_charge_id varchar(256) unique,
  invoice_expires_at timestamptz,
  paid_at timestamptz,
  access_expires_at timestamptz,
  refund_pending_at timestamptz,
  refunded_at timestamptz,
  access_revoked_at timestamptz,
  refund_status varchar(24),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  check (
    (status in ('pending', 'failed') and telegram_payment_charge_id is null)
    or
    (status in ('paid', 'refund_pending', 'refunded') and telegram_payment_charge_id is not null)
  )
);

create index if not exists tn_payments_user_created_idx
  on public.tn_payments (telegram_user_id, created_at desc);

create table if not exists public.tn_subscription_events (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete restrict,
  source_type varchar(16) not null
    check (source_type in ('trial', 'stars', 'promo', 'admin', 'adjustment')),
  source_reference varchar(256),
  duration_days integer not null check (duration_days between 1 and 365),
  starts_at timestamptz not null,
  expires_at timestamptz not null,
  created_by_telegram_user_id bigint,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  check (expires_at > starts_at)
);

create index if not exists tn_subscription_events_user_created_idx
  on public.tn_subscription_events (telegram_user_id, created_at desc);

create table if not exists public.tn_promo_codes (
  code varchar(32) primary key
    check (code = upper(code) and code ~ '^[A-Z0-9_-]{4,32}$'),
  duration_days integer not null check (duration_days between 1 and 365),
  max_uses integer not null default 0 check (max_uses between 0 and 100000),
  enabled boolean not null default true,
  expires_at timestamptz,
  created_by_telegram_user_id bigint,
  created_at timestamptz not null default now(),
  disabled_at timestamptz,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object')
);

create table if not exists public.tn_promo_redemptions (
  id uuid primary key default gen_random_uuid(),
  code varchar(32) not null references public.tn_promo_codes(code) on delete restrict,
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete restrict,
  duration_days integer not null check (duration_days between 1 and 365),
  redeemed_at timestamptz not null default now(),
  unique (code, telegram_user_id)
);

create index if not exists tn_promo_redemptions_user_idx
  on public.tn_promo_redemptions (telegram_user_id, redeemed_at desc);

create table if not exists public.tn_admin_logs (
  id bigint generated by default as identity primary key,
  actor_telegram_user_id bigint,
  action varchar(48) not null,
  target_telegram_user_id bigint,
  summary varchar(180) not null default '',
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object')
);

create index if not exists tn_admin_logs_created_idx
  on public.tn_admin_logs (created_at desc);

-- User-scoped third-party account connections. Credentials are encrypted as
-- one envelope by the Node.js backend; repository selection remains queryable.
create table if not exists public.tn_integrations (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete cascade,
  provider_id varchar(48) not null,
  external_account_id varchar(128),
  external_login varchar(128),
  enabled_for_ai boolean not null default false,
  installation_id bigint,
  pending_installation_id bigint,
  selected_repository_id bigint,
  selected_repository_full_name varchar(256),
  selected_repository_private boolean,
  credentials_ciphertext bytea,
  credentials_nonce bytea,
  credentials_auth_tag bytea,
  credentials_key_version smallint,
  token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (telegram_user_id, provider_id),
  check (
    (credentials_ciphertext is null and credentials_nonce is null
      and credentials_auth_tag is null and credentials_key_version is null)
    or
    (credentials_ciphertext is not null and credentials_nonce is not null
      and octet_length(credentials_nonce) = 12
      and credentials_auth_tag is not null
      and octet_length(credentials_auth_tag) = 16
      and credentials_key_version > 0)
  )
);

create table if not exists public.tn_integration_oauth_sessions (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete cascade,
  provider_id varchar(48) not null,
  nonce_hash varchar(128) not null,
  code_verifier_ciphertext bytea not null,
  code_verifier_nonce bytea not null check (octet_length(code_verifier_nonce) = 12),
  code_verifier_auth_tag bytea not null check (octet_length(code_verifier_auth_tag) = 16),
  crypto_key_version smallint not null check (crypto_key_version > 0),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (telegram_user_id, provider_id),
  unique (provider_id, nonce_hash)
);

create index if not exists tn_integration_oauth_expiry_idx
  on public.tn_integration_oauth_sessions (expires_at);

create table if not exists public.tn_stored_files (
  id uuid primary key default gen_random_uuid(),
  telegram_user_id bigint not null references public.tn_users(telegram_user_id) on delete cascade,
  chat_id uuid references public.tn_chats(id) on delete set null,
  message_id uuid references public.tn_messages(id) on delete set null,
  bucket_id varchar(100) not null,
  object_path text not null,
  file_name varchar(255),
  mime_type varchar(160),
  size_bytes bigint check (size_bytes is null or size_bytes >= 0),
  created_at timestamptz not null default now(),
  unique (bucket_id, object_path)
);

create index if not exists tn_stored_files_user_created_idx
  on public.tn_stored_files (telegram_user_id, created_at desc);

-- Every table is server-only. RLS is enabled as defense in depth; the app's
-- service_role credential must never leave the Node.js backend.
do $$
declare
  r record;
begin
  for r in
    select tablename
    from pg_tables
    where schemaname = 'public'
      and tablename like 'tn\_%' escape '\'
  loop
    execute format('alter table public.%I enable row level security', r.tablename);
    execute format('revoke all on table public.%I from public, anon, authenticated', r.tablename);
    execute format('grant all on table public.%I to service_role', r.tablename);
  end loop;

  for r in
    select sequence_name
    from information_schema.sequences
    where sequence_schema = 'public'
      and sequence_name like 'tn\_%' escape '\'
  loop
    execute format('revoke all on sequence public.%I from public, anon, authenticated', r.sequence_name);
    execute format('grant usage, select, update on sequence public.%I to service_role', r.sequence_name);
  end loop;
end $$;
