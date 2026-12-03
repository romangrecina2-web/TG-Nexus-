# Telegram Topics in private chats

TG Nexus uses Telegram's native topic mode in its private chat with each user.

## Layout

- **Welcome / Вітання** — language selection, Terms of Service, Privacy Policy, and welcome/help messages.
- **Settings / Налаштування** — provider, API key, model, bot commands, and settings callbacks.
- **One topic per internal chat** — each existing TG Nexus chat keeps its own history and receives its own Telegram topic.

The internal chat UUID remains the source of truth for AI history. Telegram's `message_thread_id` is only the transport mapping to that UUID.

## API configuration

At backend startup, `server.js` calls the Bot API method `setMySettings` with the following values. Internal topic creation and routing are enabled only after Telegram confirms the call; otherwise TG Nexus keeps the original General-chat behavior:

```json
{
  "has_topics_enabled": true,
  "allows_users_to_create_topics": false,
  "has_topic_sidebar": true
}
```

Topics are created through `createForumTopic`. Concurrent workers requesting the same topic share one in-flight creation and persist a single `message_thread_id`, preventing duplicate topics. The bot manages the topics; users cannot create or delete them through Telegram's topic controls.

## Storage and routing

The encrypted user record stores:

- `telegramTopics.welcome` — Welcome topic ID.
- `telegramTopics.settings` — Settings topic ID.
- `telegramTopics.chats[chatUuid]` — Telegram topic ID for an internal chat UUID.

These mappings are backend-owned and are not accepted from Mini App sync input.

Incoming messages and callback queries carry their topic ID into the update worker's async context. Outgoing text, rich messages, and documents inherit that ID unless an explicit topic is supplied. The durable outbox stores the outgoing options, so a retry retains the original topic. Regeneration callbacks also inherit the topic of the message containing the button.

Control commands are routed into Settings. Normal AI messages are associated with the internal chat mapped to their topic. A chat created from General or a system topic is assigned a dedicated topic, and its AI response is sent there.

## Fallback behavior

If Telegram cannot enable Topics or create a topic, TG Nexus keeps the existing General-chat path usable. A failed topic setup does not cause a command to be processed twice. Existing encrypted user records are migrated in memory with an empty topic map and do not need manual migration.

## Verification

Run:

```sh
npm test
npm run build:check
```

The topic tests verify topic creation idempotency, per-chat topic isolation, persistence of the topic mapping, and outbound `message_thread_id` routing.
