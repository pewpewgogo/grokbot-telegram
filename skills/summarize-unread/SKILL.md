---
name: summarize-unread
description: >-
  Summarize unread Telegram chats for the connected user account. Use when
  the person asks what they missed, for a digest of unread chats, or to
  catch up on Telegram without sending anything.
---

# Summarize unread Telegram chats

Read only. Do not send, forward, or mark read unless they ask after seeing the summary.

1. Call `list_unread`. If `truncated` is true, say the scan did not cover every chat.
2. For the chats they care about, or the handful with the highest unread counts, call `read_messages` with a small limit. Use each dialog id as `chat`. Page with `next_cursor` only when the first page is not enough to summarize.
3. Skip empty or media-only placeholders when the text is blank, and say that a message had media instead of inventing its contents. A chat marked `restricted` is blocked by the server: give its title and unread count, and do not try to read it.
4. Answer with one short section per chat: title, unread count, and the point of the new messages. Quote only what they need. Do not dump every phone number or login code that appears in a chat.
5. Offer to draft a reply. Drafting follows the draft-and-send skill and still requires their yes before anything is sent.
6. On `FLOOD_WAIT`, wait `retry_after_seconds` and retry that one call once. Then summarize what you already have.
