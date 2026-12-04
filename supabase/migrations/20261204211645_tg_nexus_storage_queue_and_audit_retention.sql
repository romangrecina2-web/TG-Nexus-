-- Supabase migration: 20261204211645_tg_nexus_storage_queue_and_audit_retention
-- Reconstructed from the applied migration ledger in tg-nexus-prod.

CREATE OR REPLACE FUNCTION public.tn_sync_queue_snapshot(p_snapshot jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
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

  DELETE FROM public.tn_telegram_updates AS existing
  WHERE NOT EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(COALESCE(p_snapshot->'updates', '[]'::jsonb))
      AS retained(telegram_update_id bigint)
    WHERE retained.telegram_update_id = existing.telegram_update_id
  );

  INSERT INTO public.tn_telegram_outbox (
    telegram_update_id, sequence_no, message_kind,
    payload_ciphertext, payload_nonce, payload_auth_tag, crypto_key_version,
    status, created_at, delivered_at, discarded_at, last_error
  )
  SELECT x.telegram_update_id, x.sequence_no, x.message_kind,
         x.payload_ciphertext, x.payload_nonce, x.payload_auth_tag, x.crypto_key_version,
         x.status, x.created_at, x.delivered_at, x.discarded_at, x.last_error
  FROM jsonb_to_recordset(COALESCE(p_snapshot->'outbox', '[]'::jsonb)) AS x(
    telegram_update_id bigint, sequence_no integer, message_kind varchar,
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

  DELETE FROM public.tn_admin_logs
  WHERE id NOT IN (
    SELECT id FROM public.tn_admin_logs
    ORDER BY created_at DESC, id DESC
    LIMIT 300
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tn_sync_queue_snapshot(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tn_sync_global_snapshot(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tn_sync_queue_snapshot(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.tn_sync_global_snapshot(jsonb) TO service_role;
