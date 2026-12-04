-- Supabase migration: 20261204015111_tg_nexus_relational_storage_rpc_v1
-- Reconstructed from the applied migration ledger in tg-nexus-prod.

-- TG Nexus: server-only RPCs for normalized relational storage.
-- All sensitive payload fields are encrypted by the Node.js application before they reach PostgreSQL.
-- SECURITY INVOKER keeps the caller's service_role privileges and RLS behavior.

CREATE OR REPLACE FUNCTION public.tn_export_storage_snapshot()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
  SELECT jsonb_build_object(
    'users', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_users AS t), '[]'::jsonb),
    'user_settings', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_user_settings AS t), '[]'::jsonb),
    'provider_credentials', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_provider_credentials AS t), '[]'::jsonb),
    'chats', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_chats AS t), '[]'::jsonb),
    'messages', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_messages AS t), '[]'::jsonb),
    'telegram_topics', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_telegram_topics AS t), '[]'::jsonb),
    'user_pro_status', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_user_pro_status AS t), '[]'::jsonb),
    'payments', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_payments AS t), '[]'::jsonb),
    'integrations', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_integrations AS t), '[]'::jsonb),
    'integration_oauth_sessions', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_integration_oauth_sessions AS t), '[]'::jsonb),
    'telegram_updates', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_telegram_updates AS t), '[]'::jsonb),
    'telegram_outbox', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_telegram_outbox AS t), '[]'::jsonb),
    'promo_codes', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_promo_codes AS t), '[]'::jsonb),
    'promo_redemptions', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_promo_redemptions AS t), '[]'::jsonb),
    'admin_logs', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM public.tn_admin_logs AS t), '[]'::jsonb)
  );
$function$;

CREATE OR REPLACE FUNCTION public.tn_sync_user_snapshot(p_user_id bigint, p_snapshot jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_now timestamptz := now();
BEGIN
  IF p_user_id IS NULL OR p_user_id <= 0 OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'Invalid TG Nexus user snapshot' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.tn_users (
    telegram_user_id, language, terms_accepted_version, terms_accepted_at,
    first_seen_at, last_seen_at, updated_at
  )
  SELECT x.telegram_user_id, x.language, x.terms_accepted_version, x.terms_accepted_at,
         COALESCE(x.first_seen_at, v_now), x.last_seen_at, v_now
  FROM jsonb_to_record(p_snapshot->'user') AS x(
    telegram_user_id bigint, language text, terms_accepted_version text,
    terms_accepted_at timestamptz, first_seen_at timestamptz, last_seen_at timestamptz
  )
  WHERE x.telegram_user_id = p_user_id
  ON CONFLICT (telegram_user_id) DO UPDATE SET
    language = EXCLUDED.language,
    terms_accepted_version = EXCLUDED.terms_accepted_version,
    terms_accepted_at = EXCLUDED.terms_accepted_at,
    last_seen_at = COALESCE(EXCLUDED.last_seen_at, public.tn_users.last_seen_at),
    updated_at = v_now;

  INSERT INTO public.tn_chats (
    id, telegram_user_id, title, model, model_explicit, sort_order, created_at, updated_at
  )
  SELECT x.id, p_user_id, x.title, x.model, x.model_explicit, x.sort_order,
         COALESCE(x.created_at, v_now), COALESCE(x.updated_at, v_now)
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'chats', '[]'::jsonb)) AS x(
    id uuid, title varchar, model varchar, model_explicit boolean,
    sort_order integer, created_at timestamptz, updated_at timestamptz
  )
  ON CONFLICT (id) DO UPDATE SET
    title = EXCLUDED.title,
    model = EXCLUDED.model,
    model_explicit = EXCLUDED.model_explicit,
    sort_order = EXCLUDED.sort_order,
    updated_at = EXCLUDED.updated_at
  WHERE public.tn_chats.telegram_user_id = p_user_id;

  INSERT INTO public.tn_user_settings (
    telegram_user_id, api_provider_id, api_base_url, api_base_url_explicit,
    api_protocol, api_auth_type, models_endpoint_enabled, default_model,
    model_explicit, active_chat_id, reasoning_effort, max_response_tokens,
    request_timeout_seconds, internet_search_enabled, sandbox_enabled,
    sandbox_internet_enabled, multi_agent_enabled, agent_count,
    sandbox_timeout_seconds, system_prompt_ciphertext, system_prompt_nonce,
    system_prompt_auth_tag, system_prompt_key_version, extra_settings, updated_at
  )
  SELECT x.telegram_user_id, x.api_provider_id, x.api_base_url, x.api_base_url_explicit,
         x.api_protocol, x.api_auth_type, x.models_endpoint_enabled, x.default_model,
         x.model_explicit, x.active_chat_id, x.reasoning_effort, x.max_response_tokens,
         x.request_timeout_seconds, x.internet_search_enabled, x.sandbox_enabled,
         x.sandbox_internet_enabled, x.multi_agent_enabled, x.agent_count,
         x.sandbox_timeout_seconds, x.system_prompt_ciphertext, x.system_prompt_nonce,
         x.system_prompt_auth_tag, x.system_prompt_key_version,
         COALESCE(x.extra_settings, '{}'::jsonb), v_now
  FROM jsonb_to_record(p_snapshot->'settings') AS x(
    telegram_user_id bigint, api_provider_id varchar, api_base_url text,
    api_base_url_explicit boolean, api_protocol varchar, api_auth_type varchar,
    models_endpoint_enabled boolean, default_model varchar, model_explicit boolean,
    active_chat_id uuid, reasoning_effort varchar, max_response_tokens integer,
    request_timeout_seconds integer, internet_search_enabled boolean,
    sandbox_enabled boolean, sandbox_internet_enabled boolean,
    multi_agent_enabled boolean, agent_count integer, sandbox_timeout_seconds integer,
    system_prompt_ciphertext bytea, system_prompt_nonce bytea,
    system_prompt_auth_tag bytea, system_prompt_key_version smallint,
    extra_settings jsonb
  )
  WHERE x.telegram_user_id = p_user_id
  ON CONFLICT (telegram_user_id) DO UPDATE SET
    api_provider_id = EXCLUDED.api_provider_id,
    api_base_url = EXCLUDED.api_base_url,
    api_base_url_explicit = EXCLUDED.api_base_url_explicit,
    api_protocol = EXCLUDED.api_protocol,
    api_auth_type = EXCLUDED.api_auth_type,
    models_endpoint_enabled = EXCLUDED.models_endpoint_enabled,
    default_model = EXCLUDED.default_model,
    model_explicit = EXCLUDED.model_explicit,
    active_chat_id = EXCLUDED.active_chat_id,
    reasoning_effort = EXCLUDED.reasoning_effort,
    max_response_tokens = EXCLUDED.max_response_tokens,
    request_timeout_seconds = EXCLUDED.request_timeout_seconds,
    internet_search_enabled = EXCLUDED.internet_search_enabled,
    sandbox_enabled = EXCLUDED.sandbox_enabled,
    sandbox_internet_enabled = EXCLUDED.sandbox_internet_enabled,
    multi_agent_enabled = EXCLUDED.multi_agent_enabled,
    agent_count = EXCLUDED.agent_count,
    sandbox_timeout_seconds = EXCLUDED.sandbox_timeout_seconds,
    system_prompt_ciphertext = EXCLUDED.system_prompt_ciphertext,
    system_prompt_nonce = EXCLUDED.system_prompt_nonce,
    system_prompt_auth_tag = EXCLUDED.system_prompt_auth_tag,
    system_prompt_key_version = EXCLUDED.system_prompt_key_version,
    extra_settings = EXCLUDED.extra_settings,
    updated_at = v_now;

  IF p_snapshot->'credential' IS NULL OR p_snapshot->'credential' = 'null'::jsonb THEN
    DELETE FROM public.tn_provider_credentials WHERE telegram_user_id = p_user_id;
  ELSE
    INSERT INTO public.tn_provider_credentials (
      telegram_user_id, provider_id, secret_ciphertext, secret_nonce,
      secret_auth_tag, crypto_key_version, key_hint, updated_at
    )
    SELECT x.telegram_user_id, x.provider_id, x.secret_ciphertext, x.secret_nonce,
           x.secret_auth_tag, x.crypto_key_version, x.key_hint, v_now
    FROM jsonb_to_record(p_snapshot->'credential') AS x(
      telegram_user_id bigint, provider_id varchar, secret_ciphertext bytea,
      secret_nonce bytea, secret_auth_tag bytea, crypto_key_version smallint,
      key_hint varchar
    )
    WHERE x.telegram_user_id = p_user_id
    ON CONFLICT (telegram_user_id, provider_id) DO UPDATE SET
      secret_ciphertext = EXCLUDED.secret_ciphertext,
      secret_nonce = EXCLUDED.secret_nonce,
      secret_auth_tag = EXCLUDED.secret_auth_tag,
      crypto_key_version = EXCLUDED.crypto_key_version,
      key_hint = EXCLUDED.key_hint,
      updated_at = v_now;
  END IF;

  INSERT INTO public.tn_messages (
    id, chat_id, role, content_ciphertext, content_nonce, content_auth_tag,
    crypto_key_version, legacy_message_id, model, request_id, reply_to_message_id,
    metadata, created_at, updated_at
  )
  SELECT x.id, x.chat_id, x.role, x.content_ciphertext, x.content_nonce,
         x.content_auth_tag, x.crypto_key_version, x.legacy_message_id, x.model,
         x.request_id, x.reply_to_message_id, COALESCE(x.metadata, '{}'::jsonb),
         COALESCE(x.created_at, v_now), v_now
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'messages', '[]'::jsonb)) AS x(
    id uuid, chat_id uuid, role varchar, content_ciphertext bytea,
    content_nonce bytea, content_auth_tag bytea, crypto_key_version smallint,
    legacy_message_id text, model varchar, request_id uuid,
    reply_to_message_id uuid, metadata jsonb, created_at timestamptz
  )
  ON CONFLICT (id) DO UPDATE SET
    role = EXCLUDED.role,
    content_ciphertext = EXCLUDED.content_ciphertext,
    content_nonce = EXCLUDED.content_nonce,
    content_auth_tag = EXCLUDED.content_auth_tag,
    crypto_key_version = EXCLUDED.crypto_key_version,
    legacy_message_id = EXCLUDED.legacy_message_id,
    model = EXCLUDED.model,
    request_id = EXCLUDED.request_id,
    reply_to_message_id = EXCLUDED.reply_to_message_id,
    metadata = EXCLUDED.metadata,
    updated_at = v_now
  WHERE EXISTS (
    SELECT 1 FROM public.tn_chats AS c
    WHERE c.id = EXCLUDED.chat_id AND c.telegram_user_id = p_user_id
  );

  DELETE FROM public.tn_messages AS m
  USING public.tn_chats AS c
  WHERE c.id = m.chat_id AND c.telegram_user_id = p_user_id
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(COALESCE(p_snapshot->'messages', '[]'::jsonb)) AS x(id uuid)
      WHERE x.id = m.id
    );

  DELETE FROM public.tn_chats AS c
  WHERE c.telegram_user_id = p_user_id
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(COALESCE(p_snapshot->'chats', '[]'::jsonb)) AS x(id uuid)
      WHERE x.id = c.id
    );

  DELETE FROM public.tn_telegram_topics WHERE telegram_user_id = p_user_id;
  INSERT INTO public.tn_telegram_topics (
    id, telegram_user_id, topic_kind, internal_chat_id,
    telegram_forum_chat_id, message_thread_id, updated_at
  )
  SELECT x.id, p_user_id, x.topic_kind, x.internal_chat_id,
         x.telegram_forum_chat_id, x.message_thread_id, v_now
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'telegram_topics', '[]'::jsonb)) AS x(
    id uuid, topic_kind varchar, internal_chat_id uuid,
    telegram_forum_chat_id bigint, message_thread_id bigint
  );

  INSERT INTO public.tn_user_pro_status (
    telegram_user_id, expires_at, trial_started_at, trial_expires_at, updated_at
  )
  SELECT p_user_id, x.expires_at, x.trial_started_at, x.trial_expires_at, v_now
  FROM jsonb_to_record(p_snapshot->'pro_status') AS x(
    expires_at timestamptz, trial_started_at timestamptz, trial_expires_at timestamptz
  )
  ON CONFLICT (telegram_user_id) DO UPDATE SET
    expires_at = EXCLUDED.expires_at,
    trial_started_at = EXCLUDED.trial_started_at,
    trial_expires_at = EXCLUDED.trial_expires_at,
    updated_at = v_now;

  UPDATE public.tn_payments AS p
  SET status = 'failed', updated_at = v_now
  WHERE p.telegram_user_id = p_user_id AND p.status = 'pending'
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(COALESCE(p_snapshot->'payments', '[]'::jsonb)) AS x(invoice_payload varchar)
      WHERE x.invoice_payload = p.invoice_payload
    );

  INSERT INTO public.tn_payments (
    telegram_user_id, invoice_payload, amount_stars, currency, duration_days,
    status, telegram_payment_charge_id, invoice_expires_at, paid_at,
    access_expires_at, refund_pending_at, refunded_at, access_revoked_at,
    refund_status, metadata, updated_at
  )
  SELECT x.telegram_user_id, x.invoice_payload, x.amount_stars, x.currency, x.duration_days,
         x.status, x.telegram_payment_charge_id, x.invoice_expires_at, x.paid_at,
         x.access_expires_at, x.refund_pending_at, x.refunded_at, x.access_revoked_at,
         x.refund_status, COALESCE(x.metadata, '{}'::jsonb), v_now
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'payments', '[]'::jsonb)) AS x(
    telegram_user_id bigint, invoice_payload varchar, amount_stars integer,
    currency varchar, duration_days integer, status varchar,
    telegram_payment_charge_id varchar, invoice_expires_at timestamptz,
    paid_at timestamptz, access_expires_at timestamptz, refund_pending_at timestamptz,
    refunded_at timestamptz, access_revoked_at timestamptz, refund_status varchar,
    metadata jsonb
  )
  WHERE x.telegram_user_id = p_user_id
  ON CONFLICT (invoice_payload) DO UPDATE SET
    amount_stars = EXCLUDED.amount_stars,
    currency = EXCLUDED.currency,
    duration_days = EXCLUDED.duration_days,
    status = EXCLUDED.status,
    telegram_payment_charge_id = EXCLUDED.telegram_payment_charge_id,
    invoice_expires_at = EXCLUDED.invoice_expires_at,
    paid_at = EXCLUDED.paid_at,
    access_expires_at = EXCLUDED.access_expires_at,
    refund_pending_at = EXCLUDED.refund_pending_at,
    refunded_at = EXCLUDED.refunded_at,
    access_revoked_at = EXCLUDED.access_revoked_at,
    refund_status = EXCLUDED.refund_status,
    metadata = EXCLUDED.metadata,
    updated_at = v_now
  WHERE public.tn_payments.telegram_user_id = p_user_id;

  INSERT INTO public.tn_promo_redemptions (
    id, code, telegram_user_id, duration_days, redeemed_at
  )
  SELECT x.id, x.code, p_user_id, x.duration_days, x.redeemed_at
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'promo_redemptions', '[]'::jsonb)) AS x(
    id uuid, code varchar, duration_days integer, redeemed_at timestamptz
  )
  ON CONFLICT (code, telegram_user_id) DO NOTHING;

  IF p_snapshot->'integration' IS NULL OR p_snapshot->'integration' = 'null'::jsonb THEN
    DELETE FROM public.tn_integrations
    WHERE telegram_user_id = p_user_id AND provider_id = 'github';
  ELSE
    INSERT INTO public.tn_integrations (
      id, telegram_user_id, provider_id, external_account_id, external_login,
      enabled_for_ai, installation_id, pending_installation_id,
      selected_repository_id, selected_repository_full_name, selected_repository_private,
      credentials_ciphertext, credentials_nonce, credentials_auth_tag,
      credentials_key_version, token_expires_at, refresh_token_expires_at,
      metadata, updated_at
    )
    SELECT x.id, p_user_id, 'github', x.external_account_id, x.external_login,
           x.enabled_for_ai, x.installation_id, x.pending_installation_id,
           x.selected_repository_id, x.selected_repository_full_name,
           x.selected_repository_private, x.credentials_ciphertext, x.credentials_nonce,
           x.credentials_auth_tag, x.credentials_key_version,
           x.token_expires_at, x.refresh_token_expires_at,
           COALESCE(x.metadata, '{}'::jsonb), v_now
    FROM jsonb_to_record(p_snapshot->'integration') AS x(
      id uuid, external_account_id varchar, external_login varchar,
      enabled_for_ai boolean, installation_id bigint, pending_installation_id bigint,
      selected_repository_id bigint, selected_repository_full_name varchar,
      selected_repository_private boolean, credentials_ciphertext bytea,
      credentials_nonce bytea, credentials_auth_tag bytea,
      credentials_key_version smallint, token_expires_at timestamptz,
      refresh_token_expires_at timestamptz, metadata jsonb
    )
    ON CONFLICT (telegram_user_id, provider_id) DO UPDATE SET
      external_account_id = EXCLUDED.external_account_id,
      external_login = EXCLUDED.external_login,
      enabled_for_ai = EXCLUDED.enabled_for_ai,
      installation_id = EXCLUDED.installation_id,
      pending_installation_id = EXCLUDED.pending_installation_id,
      selected_repository_id = EXCLUDED.selected_repository_id,
      selected_repository_full_name = EXCLUDED.selected_repository_full_name,
      selected_repository_private = EXCLUDED.selected_repository_private,
      credentials_ciphertext = EXCLUDED.credentials_ciphertext,
      credentials_nonce = EXCLUDED.credentials_nonce,
      credentials_auth_tag = EXCLUDED.credentials_auth_tag,
      credentials_key_version = EXCLUDED.credentials_key_version,
      token_expires_at = EXCLUDED.token_expires_at,
      refresh_token_expires_at = EXCLUDED.refresh_token_expires_at,
      metadata = EXCLUDED.metadata,
      updated_at = v_now;
  END IF;

  DELETE FROM public.tn_integration_oauth_sessions
  WHERE telegram_user_id = p_user_id AND provider_id = 'github';
  INSERT INTO public.tn_integration_oauth_sessions (
    id, telegram_user_id, provider_id, nonce_hash, code_verifier_ciphertext,
    code_verifier_nonce, code_verifier_auth_tag, crypto_key_version, expires_at
  )
  SELECT x.id, p_user_id, 'github', x.nonce_hash, x.code_verifier_ciphertext,
         x.code_verifier_nonce, x.code_verifier_auth_tag,
         x.crypto_key_version, x.expires_at
  FROM jsonb_to_record(p_snapshot->'oauth_session') AS x(
    id uuid, nonce_hash varchar, code_verifier_ciphertext bytea,
    code_verifier_nonce bytea, code_verifier_auth_tag bytea,
    crypto_key_version smallint, expires_at timestamptz
  )
  WHERE p_snapshot->'oauth_session' IS NOT NULL
    AND p_snapshot->'oauth_session' <> 'null'::jsonb;

END;
$function$;

CREATE OR REPLACE FUNCTION public.tn_sync_queue_snapshot(p_snapshot jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_now timestamptz := now();
BEGIN
  IF jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'Invalid TG Nexus queue snapshot' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.tn_telegram_updates (
    telegram_update_id, telegram_user_id, processing_key,
    payload_ciphertext, payload_nonce, payload_auth_tag, crypto_key_version,
    status, attempts, next_attempt_at, locked_at, locked_by,
    last_error_code, last_error_name, last_error_at,
    created_at, completed_at, dead_lettered_at
  )
  SELECT x.telegram_update_id, x.telegram_user_id, x.processing_key,
         x.payload_ciphertext, x.payload_nonce, x.payload_auth_tag, x.crypto_key_version,
         x.status, x.attempts, x.next_attempt_at, x.locked_at, x.locked_by,
         x.last_error_code, x.last_error_name, x.last_error_at,
         x.created_at, x.completed_at, x.dead_lettered_at
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'updates', '[]'::jsonb)) AS x(
    telegram_update_id bigint, telegram_user_id bigint, processing_key varchar,
    payload_ciphertext bytea, payload_nonce bytea, payload_auth_tag bytea,
    crypto_key_version smallint, status varchar, attempts integer,
    next_attempt_at timestamptz, locked_at timestamptz, locked_by varchar,
    last_error_code integer, last_error_name varchar, last_error_at timestamptz,
    created_at timestamptz, completed_at timestamptz, dead_lettered_at timestamptz
  )
  ON CONFLICT (telegram_update_id) DO UPDATE SET
    telegram_user_id = EXCLUDED.telegram_user_id,
    processing_key = EXCLUDED.processing_key,
    payload_ciphertext = EXCLUDED.payload_ciphertext,
    payload_nonce = EXCLUDED.payload_nonce,
    payload_auth_tag = EXCLUDED.payload_auth_tag,
    crypto_key_version = EXCLUDED.crypto_key_version,
    status = EXCLUDED.status,
    attempts = EXCLUDED.attempts,
    next_attempt_at = EXCLUDED.next_attempt_at,
    locked_at = EXCLUDED.locked_at,
    locked_by = EXCLUDED.locked_by,
    last_error_code = EXCLUDED.last_error_code,
    last_error_name = EXCLUDED.last_error_name,
    last_error_at = EXCLUDED.last_error_at,
    completed_at = EXCLUDED.completed_at,
    dead_lettered_at = EXCLUDED.dead_lettered_at;

  INSERT INTO public.tn_telegram_outbox (
    id, telegram_update_id, sequence_no, message_kind,
    payload_ciphertext, payload_nonce, payload_auth_tag, crypto_key_version,
    status, created_at, delivered_at, discarded_at, last_error
  )
  SELECT x.id, x.telegram_update_id, x.sequence_no, x.message_kind,
         x.payload_ciphertext, x.payload_nonce, x.payload_auth_tag, x.crypto_key_version,
         x.status, x.created_at, x.delivered_at, x.discarded_at, x.last_error
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'outbox', '[]'::jsonb)) AS x(
    id bigint, telegram_update_id bigint, sequence_no integer, message_kind varchar,
    payload_ciphertext bytea, payload_nonce bytea, payload_auth_tag bytea,
    crypto_key_version smallint, status varchar, created_at timestamptz,
    delivered_at timestamptz, discarded_at timestamptz, last_error text
  )
  ON CONFLICT (telegram_update_id, sequence_no) DO UPDATE SET
    message_kind = EXCLUDED.message_kind,
    payload_ciphertext = EXCLUDED.payload_ciphertext,
    payload_nonce = EXCLUDED.payload_nonce,
    payload_auth_tag = EXCLUDED.payload_auth_tag,
    crypto_key_version = EXCLUDED.crypto_key_version,
    status = EXCLUDED.status,
    delivered_at = EXCLUDED.delivered_at,
    discarded_at = EXCLUDED.discarded_at,
    last_error = EXCLUDED.last_error;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tn_sync_global_snapshot(p_snapshot jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'Invalid TG Nexus global snapshot' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.tn_promo_codes (
    code, duration_days, max_uses, enabled, expires_at,
    created_by_telegram_user_id, created_at, disabled_at, metadata
  )
  SELECT x.code, x.duration_days, x.max_uses, x.enabled, x.expires_at,
         x.created_by_telegram_user_id, x.created_at, x.disabled_at,
         COALESCE(x.metadata, '{}'::jsonb)
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'promo_codes', '[]'::jsonb)) AS x(
    code varchar, duration_days integer, max_uses integer, enabled boolean,
    expires_at timestamptz, created_by_telegram_user_id bigint,
    created_at timestamptz, disabled_at timestamptz, metadata jsonb
  )
  ON CONFLICT (code) DO UPDATE SET
    duration_days = EXCLUDED.duration_days,
    max_uses = EXCLUDED.max_uses,
    enabled = EXCLUDED.enabled,
    expires_at = EXCLUDED.expires_at,
    created_by_telegram_user_id = EXCLUDED.created_by_telegram_user_id,
    disabled_at = EXCLUDED.disabled_at,
    metadata = EXCLUDED.metadata;

  INSERT INTO public.tn_promo_redemptions (
    id, code, telegram_user_id, duration_days, redeemed_at
  )
  SELECT x.id, x.code, x.telegram_user_id, x.duration_days, x.redeemed_at
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'promo_redemptions', '[]'::jsonb)) AS x(
    id uuid, code varchar, telegram_user_id bigint,
    duration_days integer, redeemed_at timestamptz
  )
  ON CONFLICT (code, telegram_user_id) DO NOTHING;

  INSERT INTO public.tn_admin_logs (
    id, actor_telegram_user_id, action, target_telegram_user_id, summary, created_at, metadata
  )
  SELECT x.id, x.actor_telegram_user_id, x.action, x.target_telegram_user_id,
         x.summary, x.created_at, COALESCE(x.metadata, '{}'::jsonb)
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'admin_logs', '[]'::jsonb)) AS x(
    id bigint, actor_telegram_user_id bigint, action varchar,
    target_telegram_user_id bigint, summary varchar, created_at timestamptz, metadata jsonb
  )
  ON CONFLICT (id) DO UPDATE SET
    actor_telegram_user_id = EXCLUDED.actor_telegram_user_id,
    action = EXCLUDED.action,
    target_telegram_user_id = EXCLUDED.target_telegram_user_id,
    summary = EXCLUDED.summary,
    metadata = EXCLUDED.metadata;
END;
$function$;

REVOKE ALL ON FUNCTION public.tn_export_storage_snapshot() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tn_sync_user_snapshot(bigint, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tn_sync_queue_snapshot(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tn_sync_global_snapshot(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tn_export_storage_snapshot() TO service_role;
GRANT EXECUTE ON FUNCTION public.tn_sync_user_snapshot(bigint, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.tn_sync_queue_snapshot(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.tn_sync_global_snapshot(jsonb) TO service_role;
