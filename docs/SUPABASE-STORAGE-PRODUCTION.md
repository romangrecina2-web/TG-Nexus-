# TG Nexus production Supabase storage

## Targets and separation

- Live service: `tg-shell-bot-api`.
- Production database: `tg-nexus-prod`.
- The test bot and isolated test database remain independent.
- No test users, messages, provider keys, queue entries, payments, or other test rows are imported into production.

The production Supabase project already contains the relational schema and server-only RLS configuration. This change adds the application adapter and the additive provider-credential RPC migration; it does not recreate the database.

## Render configuration

Set these on the existing production Render service only:

| Variable | Initial value / purpose |
| --- | --- |
| `STORAGE_DRIVER` | `supabase` |
| `SUPABASE_URL` | Production Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase server-side `sb_secret_...` key (never publishable); keep only in Render |
| `SUPABASE_REMOTE_PRIMARY` | Initially `false` for dual-write bootstrap; switch to `true` only after remote data is verified |
| `SUPABASE_ALLOW_EMPTY_BOOTSTRAP` | Keep `false` unless an empty local store is explicitly confirmed and accepted |

Keep the existing `BOT_DATA_ENCRYPTION_KEY` unchanged. It encrypts sensitive payloads before they are sent to Supabase. Changing it without a controlled re-encryption procedure makes existing records unreadable.

## Bootstrap and cutover

1. Start in dual-write mode. If a local encrypted snapshot exists, the adapter imports that production state into the production database before the HTTP server starts.
2. Verify users, chats, messages, topics, provider credentials, queues, outbox, payments, and global records in the production database.
3. Only then set `SUPABASE_REMOTE_PRIMARY=true`. On restart the app loads Supabase as canonical storage and writes an encrypted pending journal before acknowledging durable changes.
4. Leave `SUPABASE_ALLOW_EMPTY_BOOTSTRAP=false` after initial setup.

The adapter fails closed if local and remote stores both contain data without a completed migration marker, if a primary marker refers to a different Supabase project, or if remote-primary is enabled while the database is empty. Do not bypass these checks to force startup.

Render's free filesystem is ephemeral, so a local encrypted snapshot might no longer exist after an earlier restart or spin-down. If bootstrap fails because both local and remote stores are empty, stop and confirm whether a genuinely fresh production start is acceptable before enabling the empty-bootstrap flag.

## Provider credentials

Each user's provider keys are encrypted by the application before storage. Up to 15 providers are retained per user; the oldest saved credential is evicted when the limit is exceeded. The v2 RPC reconciles the credential set atomically with the user snapshot.

## Security and backups

- RLS remains enabled on the relational tables.
- Anonymous and authenticated roles must not receive access to sensitive rows or storage RPCs.
- Never place the Supabase secret key or application encryption key in Git, Mini App code, Telegram messages, or logs.
- Production Supabase is the live datastore, not a backup. Configure encrypted off-site logical backups and rehearse restoration separately.
- Test data remains in the isolated test database; never point the test service at production.

## Rollback

Once remote-primary mode writes its encrypted project marker, the adapter deliberately blocks local-only fallback. Rollback must use code that still supports the same Supabase project and storage format; do not switch to `STORAGE_DRIVER=local` as a recovery shortcut.
