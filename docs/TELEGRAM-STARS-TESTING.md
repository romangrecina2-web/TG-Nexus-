# Telegram Stars — isolated test environment

This branch is for testing Telegram Stars with a bot created in Telegram's dedicated test environment.

## Render environment

Set these variables only on the isolated test service:

- `BOT_TOKEN`: token issued by the test-environment BotFather.
- `TELEGRAM_TEST_SERVER=true`: routes Bot API methods to `/bot<TOKEN>/test/METHOD`.
- `PRO_BILLING_ENABLED=true`: enables the existing Pro checkout flow.
- `BOT_DATA_ENCRYPTION_KEY`: a separate 32-byte encryption key for test data.
- `WEBHOOK_SECRET`: a separate random webhook secret (at least 32 bytes).
- `DATA_DIR=./data`: test data directory.

The test service must not reuse the production bot token, webhook secret, encryption key, or data directory.

## Payment test

1. Open the test bot in a Telegram client logged into the dedicated test environment.
2. Send `/start` and accept the current terms.
3. Send `/pro` and select a Stars plan.
4. Complete the test checkout.
5. Confirm that `successful_payment` is received and `/mypro` reports the added days.

The existing billing handler creates invoices in `XTR`, validates `pre_checkout_query`, and applies each Telegram charge only once. For digital goods in Stars, no provider token is included.

## Isolation

The Render service deploys this branch only. Do not point the production Render service at this branch, and do not enable billing on the production service as part of this test.
