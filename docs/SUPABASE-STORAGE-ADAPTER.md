# Supabase relational storage adapter

## Status

The relational adapter is implemented behind an explicit feature flag. The default remains STORAGE_DRIVER=local. The Render production service is not switched by this change, and no live user data has been copied or modified.

The existing encrypted file store remains available as the migration source and recovery copy. In dual-write mode it is written before remote synchronization. In experimental remote-primary mode, the original snapshot is retained unchanged and only the encrypted pending journal is written for subsequent mutations. The server only accepts startup after the Supabase snapshot has been read or the initial local-to-Supabase transfer has completed.

**Experimental remote-primary mode:** set `SUPABASE_REMOTE_PRIMARY=true` together with `STORAGE_DRIVER=supabase` only after a verified off-site backup and restore rehearsal. The first startup imports the existing encrypted local snapshot and verifies that Supabase contains data, then writes an encrypted project-bound marker. After that, the full local snapshot and its `.bak` are retained as recovery copies and are no longer rewritten for every save. New changes go to an AES-256-GCM encrypted `.pending` journal, flushed to Supabase before the relevant webhook/API acknowledgement. The journal is removed only after all corresponding RPC writes succeed. A restart replays the journal before starting the bot.

The marker blocks local-only/dual-write fallback and startup fails closed if the marked Supabase database is empty or the marker belongs to another project. A separate encrypted `.supabase-import` marker is written before the first import RPC; if an import is interrupted after only some tables were written, the next startup replays the complete original local snapshot idempotently before activating remote-primary. A pending journal without a primary marker also blocks startup. The initial remote-primary import must result in a non-empty Supabase snapshot; an empty bootstrap stays in dual-write mode. The journal has its own 50 MiB bound. Nested user objects are tracked through mutation proxies so a cached user changed after an intermediate Outbox flush is still journaled. This mode keeps the old snapshot on disk; it stops rewriting it, but does not reclaim its existing disk space. It is experimental and is not enabled in Render.

**Current v1 limitation:** `STORAGE_DRIVER=supabase` is a dual-write mode, not remote-primary. Every save still rewrites the full encrypted local snapshot and remains subject to the 50 MiB `MAX_STORED_BYTES` limit. It therefore does not yet reduce Render disk usage or remove the local-file dependency. Do not treat this version as the final replacement for local storage.

## Configuration

Set these backend-only environment variables when preparing a controlled migration:

| Variable | Purpose |
| --- | --- |
| STORAGE_DRIVER | local or supabase |
| SUPABASE_URL | HTTPS URL of the existing tg-nexus-prod project |
| SUPABASE_SERVICE_ROLE_KEY | Service-role key; server-side only |
| BOT_DATA_ENCRYPTION_KEY | Existing 32-byte key, unchanged from the encrypted file store |

Do not put secrets in .env.example, source code, GitHub Actions variables or user-facing logs. Add the actual values only to the backend's private environment.

**Do not rotate BOT_DATA_ENCRYPTION_KEY during the migration.** The same key is required to read the old encrypted file and decrypt data already stored in Supabase. Key rotation needs a separate re-encryption procedure.

## Data layout

The adapter maps current runtime state into the existing normalized tables:

| Runtime data | Supabase tables |
| --- | --- |
| Telegram identity and legal consent | tn_users |
| Provider endpoint and model settings | tn_user_settings |
| Provider API key | tn_provider_credentials |
| Chats and messages | tn_chats, tn_messages |
| Telegram forum topic IDs | tn_telegram_topics |
| PRO status and trial | tn_user_pro_status |
| Stars invoices and payment history | tn_payments |
| Promo codes and redemptions | tn_promo_codes, tn_promo_redemptions |
| GitHub integration and OAuth state | tn_integrations, tn_integration_oauth_sessions |
| Telegram queue and outbox | tn_telegram_updates, tn_telegram_outbox |
| Admin audit log | tn_admin_logs |

Existing message attachments remain inside the encrypted message payload so older message records can round-trip without losing their Telegram file IDs. The standalone tn_message_attachments, tn_stored_files, tn_user_pending_actions and tn_subscription_events tables are reserved for future extraction of those concerns; the current runtime does not yet use them as independent stores.

The bot currently stores Telegram media references (`file_id` and MIME type) inside the encrypted message payload; it does not download or upload the media bytes into Supabase Storage. Generated documents are held as encrypted Outbox payloads until delivery. Therefore, there are currently no Supabase Storage object bytes included in the migration. The `tn_stored_files` and `tn_message_attachments` tables are schema groundwork only; their application-level upload/download and independent object-backup workflow remain future work.

## Encryption and access control

The adapter encrypts message bodies, provider credentials, system prompts, Telegram updates, outbox payloads, GitHub OAuth credentials and PKCE values in the Node.js process using AES-256-GCM before sending them to Postgres. Auxiliary settings are also serialized into an authenticated encrypted envelope. Each encrypted record uses a fresh 12-byte nonce and a 16-byte authentication tag, with a key-version field.

The RPC functions use SECURITY INVOKER, have execution revoked from PUBLIC, anon and authenticated, and are granted to service_role only. The underlying tables retain RLS and server-only table grants. Never use the service-role key in a browser, Mini App or Telegram client.

## Startup and synchronization behavior

1. The backend initializes storage before creating the HTTP listener or starting the Telegram worker.
2. If Supabase already contains relational data and the local encrypted file has a valid Supabase migration marker, Supabase is treated as canonical and the local snapshot is refreshed.
3. If Supabase is empty but the local encrypted file has data, the adapter uploads the local snapshot. User data, queue state and global promo/admin data are synchronized through separate transactional RPCs.
4. If both stores contain data but the local file has no migration marker, startup stops rather than guessing which copy is newer.
5. In dual-write mode, each mutation is first written to the encrypted local file and marked as pending synchronization. In remote-primary mode, changes are written to the encrypted pending journal. The worker and API paths flush pending changes to Supabase before acknowledging completion. Outbox entries are flushed as pending before a Telegram send, then flushed again after the delivered/discarded status changes. Failed remote writes retain the pending state for retry after restart.
6. A Supabase read or write error is surfaced to the caller. The adapter does not silently switch back to local-only mode.

The queue snapshot retains the same bounded processing history as the existing runtime. Outbox rows use a Postgres identity sequence, while (telegram_update_id, sequence_no) remains the idempotent key. Admin logs are capped at the current runtime retention limit.

## Controlled migration procedure

Do not set STORAGE_DRIVER=supabase in production until all of the following are true:

1. The exact current encrypted file from the running backend has been copied to a private, encrypted backup location and its integrity has been checked.
2. The Supabase project backup procedure is configured independently of the public GitHub repository.
3. The same encryption key and Supabase service-role key are present only in the backend's private environment.
4. The adapter's unit tests and GitHub Actions checks pass.
5. If there is genuinely no local snapshot and the Supabase project is verified empty, explicitly set SUPABASE_ALLOW_EMPTY_BOOTSTRAP=true for that first startup.
6. A staging run confirms user count, chat/message count, provider-key decryption, GitHub reconnect state, forum topics, payment idempotency, promo redemptions, queue recovery and outbox delivery.
7. A restore test confirms that an encrypted snapshot can be read with the configured application key.
8. A rollback plan is ready and the old storage is retained unchanged.

The initial transfer uses the local encrypted file if Supabase is empty. Do not start a second backend instance against the same database while a migration or queue worker is active.

## Rollback and recovery

Do not delete telegram-bot-store.enc or its .bak file after the first Supabase run. Do not drop public.tg_nexus_state or any legacy table as part of this adapter rollout. Both are retained until a separately reviewed cleanup step.

If a deployment fails, first stop writes and inspect the local storageMeta.pendingRemoteSync marker and Supabase row counts. Do not point an older local-only process at a newer database and assume it will merge changes. If Supabase has accepted writes after the local snapshot, restore from the verified database/off-site backup or rehydrate the local snapshot from Supabase using the same encryption key.

## Tests

test/supabase-storage.test.js covers configuration validation, remote error handling, encryption of user/message/provider/GitHub/queue payloads and round-trip reconstruction of the runtime state. npm test also runs the generated bundle check.

A passing unit test is not a production migration. The live cutover still requires an encrypted backup of the running Render file and a staging/restore rehearsal.