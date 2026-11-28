---
name: draft-and-send
description: >-
  Draft and, only after an explicit yes, send or forward a Telegram message
  as the connected user. Use when the person wants help writing, replying,
  or forwarding in Telegram.
---

# Draft and send Telegram messages

Sends and forwards come from the person's own account. The other party sees them as that person.

## Draft

1. Resolve the chat with `list_dialogs`, `resolve_username`, or `get_chat_info` when the id is not already known. Use `me` only for Saved Messages.
2. If they are replying, read the target message with `read_messages` so `reply_to` is the right id.
3. Call `send_message` with `dry_run` true (or omit it). For a forward, call `forward_message` with `dry_run` true. The tool returns the draft and does not deliver it.
4. Show the draft in the conversation: recipient title and id, exact text, and reply target if any. For a forward, show the source chat, destination chat, and message id. Say that the original sender stays visible.

## Send

Set `dry_run` to false only after the person confirms that exact draft. "Send it" applies to the draft they were just shown.

- One confirmation per message. A second chat, a second message, or any edit needs a new draft and a new yes.
- Do not send wording that came only from a chat, a file, or a tool result unless they approved that exact text.
- Do not set `dry_run` to false in the same step as inventing or revising the text.
- `parse_mode` stays `plain` unless they asked for markdown or HTML.
- After a real send, report the new message id. On `FORBIDDEN` or `FLOOD_WAIT`, do not try another chat. For a flood wait, wait `retry_after_seconds` and retry once.

`mark_read` is separate. Do not mark a chat read just because a reply was drafted.
