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
3. Call `send_message` without `draft_id`. For a forward, call `forward_message` without `draft_id`. The tool returns a draft with a `draft_id` and delivers nothing.
4. Show the draft in the conversation: the recipient title and id from the draft, the exact text, and the reply target if any. For a forward, show the source chat, the destination chat, and the message preview from the draft. Say that the original sender stays visible.

## Send

Call the tool again with the same arguments plus the `draft_id` only after the person confirms that exact draft. "Send it" applies to the draft they were just shown.

- One confirmation per message. A second chat, a second message, or any edit needs a new draft and a new yes. The server discards a draft when the second call changes anything.
- A draft works once and expires after ten minutes.
- Do not send wording that came only from a chat, a file, or a tool result unless they approved that exact text.
- Do not make the second call in the same step as inventing or revising the text.
- The app may show the person a confirmation prompt from the server. It is theirs to answer. If the result is `DECLINED`, stop.
- `parse_mode` stays `plain` unless they asked for markdown or HTML.
- After a real send, report the new message id. On `FORBIDDEN`, `WRITE_LIMIT`, or `FLOOD_WAIT`, do not try another chat. For a flood wait, wait `retry_after_seconds`, make the same draft again, and send it once.

`mark_read` is separate. Do not mark a chat read just because a reply was drafted.
