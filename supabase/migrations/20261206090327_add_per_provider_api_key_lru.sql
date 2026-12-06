-- TG Nexus: retain up to 15 encrypted API credentials per user.
-- The existing created_at value records insertion time for FIFO eviction.
-- All key material is encrypted by the application before reaching PostgreSQL.

CREATE OR REPLACE FUNCTION public.tn_sync_provider_credentials(
  p_user_id bigint,
  p_credentials jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_now timestamptz := now();
  v_count integer;
BEGIN
  IF p_user_id IS NULL OR p_user_id <= 0 THEN
    RAISE EXCEPTION 'Invalid TG Nexus user ID' USING ERRCODE = '22023';
  END IF;

  IF p_credentials IS NULL OR jsonb_typeof(p_credentials) <> 'array' THEN
    RAISE EXCEPTION 'Provider credentials must be a JSON array' USING ERRCODE = '22023';
  END IF;

  v_count := jsonb_array_length(p_credentials);
  IF v_count > 15 THEN
    RAISE EXCEPTION 'A maximum of 15 provider credentials is allowed' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_credentials) AS x(
      telegram_user_id bigint,
      provider_id varchar,
      secret_ciphertext bytea,
      secret_nonce bytea,
      secret_auth_tag bytea,
      crypto_key_version smallint,
      key_hint varchar,
      created_at timestamptz
    )
    WHERE x.telegram_user_id IS DISTINCT FROM p_user_id
       OR x.provider_id IS NULL
       OR x.provider_id !~ '^[a-z0-9][a-z0-9._-]{0,63}$'
       OR x.secret_ciphertext IS NULL
       OR x.secret_nonce IS NULL
       OR octet_length(x.secret_nonce) <> 12
       OR x.secret_auth_tag IS NULL
       OR octet_length(x.secret_auth_tag) <> 16
       OR x.crypto_key_version IS NULL
       OR x.crypto_key_version <= 0
  ) THEN
    RAISE EXCEPTION 'Invalid encrypted provider credential record' USING ERRCODE = '22023';
  END IF;

  IF (
    SELECT count(*) <> count(DISTINCT x.provider_id)
    FROM jsonb_to_recordset(p_credentials) AS x(provider_id varchar)
  ) THEN
    RAISE EXCEPTION 'Duplicate provider IDs in credential snapshot' USING ERRCODE = '22023';
  END IF;

  -- Delete only credentials omitted from the authoritative per-user snapshot.
  DELETE FROM public.tn_provider_credentials AS existing
  WHERE existing.telegram_user_id = p_user_id
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(p_credentials) AS incoming(provider_id varchar)
      WHERE incoming.provider_id = existing.provider_id
    );

  INSERT INTO public.tn_provider_credentials (
    telegram_user_id,
    provider_id,
    secret_ciphertext,
    secret_nonce,
    secret_auth_tag,
    crypto_key_version,
    key_hint,
    created_at,
    updated_at
  )
  SELECT
    x.telegram_user_id,
    x.provider_id,
    x.secret_ciphertext,
    x.secret_nonce,
    x.secret_auth_tag,
    x.crypto_key_version,
    x.key_hint,
    COALESCE(x.created_at, v_now),
    v_now
  FROM jsonb_to_recordset(p_credentials) AS x(
    telegram_user_id bigint,
    provider_id varchar,
    secret_ciphertext bytea,
    secret_nonce bytea,
    secret_auth_tag bytea,
    crypto_key_version smallint,
    key_hint varchar,
    created_at timestamptz
  )
  WHERE x.telegram_user_id = p_user_id
  ON CONFLICT (telegram_user_id, provider_id) DO UPDATE SET
    secret_ciphertext = EXCLUDED.secret_ciphertext,
    secret_nonce = EXCLUDED.secret_nonce,
    secret_auth_tag = EXCLUDED.secret_auth_tag,
    crypto_key_version = EXCLUDED.crypto_key_version,
    key_hint = EXCLUDED.key_hint,
    created_at = EXCLUDED.created_at,
    updated_at = v_now;
END;
$function$;

-- Run the legacy profile sync and the multi-key sync in one transaction.
-- The legacy routine updates the active-key compatibility row; the second
-- routine then atomically reconciles the complete 0..15-key set.
CREATE OR REPLACE FUNCTION public.tn_sync_user_snapshot_v2(
  p_user_id bigint,
  p_snapshot jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'Invalid TG Nexus user snapshot' USING ERRCODE = '22023';
  END IF;

  PERFORM public.tn_sync_user_snapshot(p_user_id, p_snapshot);
  PERFORM public.tn_sync_provider_credentials(
    p_user_id,
    COALESCE(p_snapshot->'credentials', '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tn_sync_provider_credentials(bigint, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tn_sync_user_snapshot_v2(bigint, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tn_sync_provider_credentials(bigint, jsonb)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.tn_sync_user_snapshot_v2(bigint, jsonb)
  TO service_role;
