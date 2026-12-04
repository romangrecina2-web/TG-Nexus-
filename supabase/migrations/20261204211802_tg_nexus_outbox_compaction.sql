-- Supabase migration: 20261204211802_tg_nexus_outbox_compaction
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

  DELETE FROM public.tn_telegram_outbox AS existing
  WHERE NOT EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(COALESCE(p_snapshot->'outbox', '[]'::jsonb))
      AS retained(telegram_update_id bigint, sequence_no integer)
    WHERE retained.telegram_update_id = existing.telegram_update_id
      AND retained.sequence_no = existing.sequence_no
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tn_sync_queue_snapshot(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tn_sync_queue_snapshot(jsonb) TO service_role;
