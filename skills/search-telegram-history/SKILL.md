---
name: search-telegram-history
description: >-
  Search the connected Telegram account's message history, either in one
  chat or across chats. Use when the person asks to find an old message,
  a link, a decision, or who said something.
---

# Search Telegram history

1. Decide the scope. Pass `chat` to search inside one conversation. Omit `chat` for a global search. Global search still only covers chats this account can see, and it leaves out chats the server blocks.
2. Call `search_messages` with a short query. Prefer words they used. A query cannot look up an arbitrary phone number.
3. If the result has `next_cursor` and you still have not found the message, call again with that cursor and the same query and chat. Stop when you have enough, the cursor is absent, or a few pages have not helped. Tell them the search is incomplete if you stop early. A global search can end before it reaches old messages. When they expect an older message in a chat you can name, search inside that chat.
4. On `INVALID_CURSOR`, start that search again without a cursor.
5. On `FLOOD_WAIT`, wait `retry_after_seconds` and retry once.
6. Report the chat, date, sender, and the relevant lines. Use `get_chat_info` when a result only has an id and they need a title. Do not send or forward a found message unless they then confirm a draft.
7. Keep the results in this conversation. Do not copy a pile of private history into some other tool unless they asked for that.
