-- The kernel's names for a chat in stored JSON (plugin-api 2.0.0,
-- byte5ai/idaria#2978).
--
-- The kernel renamed `conversationId` to `chatId` in every contract the
-- engine uses, and the value `conversation_members` of a card question to
-- `chat_members`. The engine reads and writes the new names; this moves what
-- an earlier version stored and a later one reads back:
--
--   outbox.payload.conversationId                -> chatId  (a post to a
--                                                   session chat that has
--                                                   not gone out yet)
--   sessions.capability_snapshot.conversationId  -> chatId
--   cards.card ... candidates: conversation_members -> chat_members
--
-- The columns `conversation_id` of the moderations and of the sessions keep
-- their name: 0001 and 0008 create them and their indexes, and a migration
-- that was applied is never edited and stays re-runnable. Rows carry the column as `chatId`
-- (src/db/sql.ts). The event log is append-only and is not rewritten; nothing
-- reads a chat id out of an event's payload.

UPDATE plg_idaria_agent_facilitator_outbox
   SET payload = (payload - 'conversationId') || jsonb_build_object('chatId', payload -> 'conversationId')
 WHERE payload ? 'conversationId';

UPDATE plg_idaria_agent_facilitator_sessions
   SET capability_snapshot = (capability_snapshot - 'conversationId') || jsonb_build_object('chatId', capability_snapshot -> 'conversationId')
 WHERE capability_snapshot ? 'conversationId';

UPDATE plg_idaria_agent_facilitator_cards
   SET card = replace(card::text, '"candidates": "conversation_members"', '"candidates": "chat_members"')::jsonb
 WHERE card::text LIKE '%"candidates": "conversation_members"%';
