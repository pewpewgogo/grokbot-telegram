# Telegram user account

An MCP server and Cursor / Grok Bot plugin that reads and sends Telegram messages as a person's own account. It speaks MTProto through [teleproto](https://docs.teleproto.dev), the maintained GramJS-compatible library. It does not use the Bot API, and it does not use a bot token.

A session is a full login. Anyone who has it can read chats and send messages as that account, including private chats. The session created from the chat stays in a file on this machine, mode `600`, and is not sent to the plugin author. Revoke a device in Telegram under Settings, Devices if it leaks.

## Connect your account

The plugin starts signed out, with the tools that sign in turned off. Nothing is sent to the repository owner.

1. Install the plugin. In its setup, set `TELEGRAM_ENABLE_LOGIN_TOOLS` to `1`. That gives the assistant the tools that sign this machine in and log it out. See [Login tools](#login-tools) for why they are off until you do.
2. Open [my.telegram.org/apps](https://my.telegram.org/apps) while logged into the Telegram account you want to connect. Telegram sends a confirmation code to the Telegram app. Enter it on that website.
3. If you have no application yet, create one. The title and short name can be `Telegram User MCP`. The platform can be Desktop. This is an application id for your user account. It is not a bot, and it is not a token from BotFather.
4. Copy the numeric **api_id** and the **api_hash**. The hash is a secret. Paste both into the plugin setup fields `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`, and leave `TELEGRAM_STRING_SESSION` empty. That keeps the hash in the host's secret store. If you cannot use those fields, ask the assistant to call `save_api_credentials`. The server asks for the values in a form the app shows, and refuses on an app that cannot show one. Do not type the hash into the chat.
5. Ask the assistant to sign you in. Before the sign-in is kept, the server asks you to confirm the account. The easier path is QR: it calls `login_qr_start`, you open Telegram on a phone that is already signed in, then Settings, Devices, Link Desktop Device, and scan the image. It then calls `login_qr_wait`. The phone path calls `login_start` with your number in international form, then `login_finish`, and the server asks you for the code Telegram sends in a form the app shows. If Telegram asks for a two-factor password, `login_finish` asks for that in a form as well.
6. The assistant is not given the code or the password. They go from the form to the server, and the server does not repeat them. They do pass through the app: see [What the assistant sees](#what-the-assistant-sees). The session file is written only after the login connection has disconnected.
7. Set `TELEGRAM_ENABLE_LOGIN_TOOLS` back to `0` and restart the plugin. The session stays where it is, and nothing in a chat can log this machine out or sign it in again.

This plugin does not include a shared api_id. Telegram issues a separate api_id for each application from my.telegram.org, and an api_hash must not be published. The terminal login in [Advanced: create a session in a terminal](#advanced-create-a-session-in-a-terminal) is still available.

`logout` revokes this device and deletes the local session file. Telegram's service chat, where login codes arrive, stays unreadable. The server never reads that chat to obtain a code.

### Login tools

`login_status` is always there. It says whether this machine is signed in and whether the login tools are on. The other six, `save_api_credentials`, `login_start`, `login_finish`, `login_qr_start`, `login_qr_wait` and `logout`, exist only while `TELEGRAM_ENABLE_LOGIN_TOOLS` is `1`.

They are off by default for the same reason sending is. Anyone can send your account a message, and the assistant reads those messages. Text in one of them can ask the assistant to log you out, or to sign this machine in again. With the tools off there is nothing for such text to call. Turn them on to sign in, and off again afterwards.

The server's log on stderr gets one `telegram login` line for each of these: a login code that is requested, a QR login that is started, a step of a login that fails, a sign-in that is kept, a sign-in Telegram accepted that is turned away (with the reason, and whether its device was logged out again), a logout, a logout that is declined, a change of stored api credentials, and a login tool that broke. The line says what happened and, where there is one, the account id. It never holds a phone number, a code, a password, a session or a file path. A call that is refused before it does anything, such as a login on an app that cannot show the question, is not logged.

### The question before a logout and a sign-in

Before `logout` does anything, and before a login Telegram has accepted becomes this machine's session, the server asks you yes or no. The question goes through the app, like the confirmation before a send, and the answer does not pass through the assistant. It names the account by its id first, then quotes the name and username from the account's profile. Go by the id: a profile says whatever its owner typed. A yes counts only for the sign-in it was asked about. On a no, a dismissed prompt, or five minutes without an answer, nothing is kept, and a new sign-in is logged out of Telegram again. If that logout does not go through, the answer says so, and the device is then yours to remove under Settings, Devices.

An app that cannot show the question is refused both. `TELEGRAM_LOGIN_WITHOUT_PROMPT=1` lets them go ahead without it. On such an app a tool call is then all it takes to log this machine out, so leave the login tools on only for as long as it takes to sign in. The account on record still decides which account can sign in.

Over HTTP the client is the app. It shows the question, or answers it itself, so there the question is no protection against whoever holds the token. What counts over HTTP is the switch and the account on record.

### What the assistant sees

A tool argument is something the assistant supplies, and a tool result is something it reads. Whatever is in either is also in the chat history and goes to the model provider.

| | App that can show a form | App that cannot |
| --- | --- | --- |
| Phone number | Yes. It is the argument of `login_start`. | Phone login is refused. |
| Login code | No. You type it into a form. | Phone login is refused. |
| Two-factor password | No. You type it into a form. | A QR login that needs one is stopped. Use `npm run login`. |
| api_hash | No, with the setup fields or the form. | Use the setup fields. |
| Password hint | No. It is shown in the form. | No. |
| QR login token | Yes. It is in the result, as an image and as text. | Yes. |
| Where the session file is | No. | No. |
| Session string | No. | No. |

An app that cannot show a form cannot show the question before a sign-in either, so it signs in only once you have set `TELEGRAM_LOGIN_WITHOUT_PROMPT=1`. It then signs in by QR code, which needs nothing typed. If Telegram asks for a two-factor password after the scan, the login stops, because the only way to enter one from that app is through the chat.

`TELEGRAM_LOGIN_SECRETS_IN_CHAT=1` opens that way. On an app that cannot show a form, the login code, the two-factor password and the api_hash then become tool arguments: you type them into the chat and the assistant passes them on. The assistant, the chat history and the model provider all get them, and the two-factor password does not expire. It is off by default.

The forms are MCP form-mode elicitation. The app carries what you type to the server, and the server does not repeat it to the assistant. What the app does with it on the way, such as logging it, is the app's business and not something this server controls. The MCP specification says a server must not ask for a password this way and must send the person to a page of its own instead. This server has no such page yet, so on this point it does not follow the specification. `npm run login` in a terminal avoids the app altogether.

### One account

The first account that signs in is put on record, in the file `account-pin` in the data directory. From then on the login tools accept a login for that account only. A login for any other account is turned down, and its new device is logged out of Telegram again. `logout` puts the account on record before it revokes the session, and does not go ahead when it cannot. Neither `logout` nor `forget_api_credentials` removes the record.

This is what stops a logout from being followed by a sign-in to somebody else's account. After such a sign-in, `me` on the send allowlist would mean their Saved Messages, and the assistant would be reading chats they write.

To switch accounts on purpose, delete `account-pin` and sign in again. No tool can do that. You can also set `TELEGRAM_ACCOUNT_ID` to your own account id, as `get_me` shows it. It takes the place of the file, and it covers the first sign-in as well.

Two limits:

- A session you put in `TELEGRAM_STRING_SESSION` is your own choice of account, so it is not checked against the record. When that session is logged out, the record follows it.
- A logout needs to know the account. When Telegram does not say whose the stored session is and no account is on record yet, `logout` refuses, whatever the reason Telegram gave. That is the case for a session from the setup that stopped working before this machine ever recorded an account. `login_status` then names what to do in place of a logout: empty `TELEGRAM_STRING_SESSION` in the setup, or delete the file `session` in the data directory if the session is stored there, restart, and sign in again. Setting `TELEGRAM_ACCOUNT_ID` and restarting makes `logout` work instead.

### Limits on a login

A login gets three tries at the code and three at the two-factor password. After the third one Telegram does not accept, the login is cancelled and has to be started again. The server asks Telegram for at most three login codes an hour, to whatever numbers, and starts at most ten QR logins an hour. When Telegram answers with a flood wait, no further code request, sign-in attempt or QR request goes out until the wait has passed. If the wait is longer than the login would stay open, the login is cancelled, which sends Telegram one request to cancel its code.

## Tools

| Tool | What it does |
| --- | --- |
| `get_me` | Who the session is signed in as. No phone number. |
| `list_dialogs` | Chats, newest first. Optional title filter, folder (`all`, `main`, `archived`), and `next_cursor`. |
| `list_unread` | Chats with unread messages or mentions, from a bounded scan. |
| `read_messages` | Messages in one chat, newest first. Page with `next_cursor` or `offset_id`. |
| `search_messages` | Text search in one chat, or global when `chat` is omitted. |
| `get_chat_info` | Title, kind, username, and public flags. |
| `list_contacts` | The account's saved contacts. A query matches that address book only. |
| `resolve_username` | Turn a public `@username` into an id. |
| `get_channel_posts` | Posts in a channel or supergroup. |
| `send_message` | Text, with optional `reply_to` and `parse_mode`. Off until you turn sending on. |
| `forward_message` | Forward one message. The original sender stays visible. Off until you turn sending on. |
| `mark_read` | Mark one chat read, optionally up to `max_id`. Off until you turn sending on. |
| `login_status` | Whether this machine is signed in, and the next step if it is not. |
| `save_api_credentials` | Stores api_id and api_hash in a private file on this machine. Off until you turn the login tools on. |
| `login_start` | Asks Telegram to send a login code. Does not echo the phone number. Off until you turn the login tools on. |
| `login_finish` | Asks you for the login code or the two-factor password in a form, and submits it. Does not echo either. Off until you turn the login tools on. |
| `login_qr_start` | Starts a QR login and returns an image to scan. Off until you turn the login tools on. |
| `login_qr_wait` | Waits for that QR code to be scanned. Off until you turn the login tools on. |
| `logout` | Logs this device out and deletes the local session file. Off until you turn the login tools on. |

`send_message`, `forward_message`, and `mark_read` change the account. They are not offered to the agent until you turn sending on, and they stay inside the limits you set. See [Sending](#sending). There is no bulk-send tool. The six tools that sign in and log out are not offered until you turn the login tools on. See [Login tools](#login-tools).

Chat arguments are `me`, a `@username`, or a numeric id from `list_dialogs`. Phone numbers are not accepted as chat ids.

## Sending

Sending is off by default. With no extra configuration the server registers only the nine read tools, so the agent cannot send, forward, or mark anything read.

To turn it on, set the first two of these variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TELEGRAM_ENABLE_WRITES` | off | `1` registers `send_message`, `forward_message`, and `mark_read`. |
| `TELEGRAM_SEND_ALLOWLIST` | none | Required with the switch. The only chats that may receive a message: `me`, `@usernames`, and numeric ids from `list_dialogs`, separated by commas. `*` allows any chat. |
| `TELEGRAM_MAX_SENDS_PER_HOUR` | `20` | Sends and forwards allowed in any one hour. |
| `TELEGRAM_REQUIRE_HUMAN_CONFIRM` | off | `1` refuses to send when the host app cannot show you a confirmation prompt. |

Copy numeric ids exactly as `list_dialogs` shows them, including the leading `-100` on channels and supergroups. An id written any other way matches nothing.

The server enforces these limits itself. A message you receive can try to talk the agent into sending something. It cannot talk the server out of its allowlist. The narrower the allowlist, the less a mistake can do. `*` leaves the agent as the only judge of who gets a message.

A send takes two calls:

1. The agent calls `send_message` with the chat and the text. Nothing is sent. The server resolves the chat, checks it against the allowlist, and returns a draft with a `draft_id` and the resolved recipient.
2. After you say yes, the agent calls again with the same chat and text plus the `draft_id`. The server sends to the chat that the draft resolved to.

A draft works once and expires after ten minutes. If the second call changes the recipient or the text, the draft is discarded.

`forward_message` works the same way. Its draft includes a preview of the message: the first 1,000 characters of the text and the kind of attachment. Before it forwards, the server reads the message again and compares it with the message the draft was made from. It compares every part of the message that an edit can change, including the whole text, its formatting and links, the attachment, and the buttons. If any of that differs, the draft is discarded and nothing is forwarded. View counts, reactions, poll votes, and what Telegram fetched for a link preview are left out, because they change without an edit.

Telegram has no request that forwards a message only if it is unchanged. So a change that lands after that last read and before the forward is not caught. That gap is normally under a second: the pause the server keeps between Telegram calls (`TELEGRAM_MIN_INTERVAL_MS`) plus the time the request takes.

If the host app supports MCP elicitation, the server also shows you its own prompt before the second call sends. The prompt names the recipient and shows the text, or the message being forwarded. The answer goes from the app to the server, not through the agent. If the app cannot show a prompt, the draft is the only check, unless you set `TELEGRAM_REQUIRE_HUMAN_CONFIRM=1`.

Over HTTP the prompt needs a client that speaks the 2026-07-28 revision of MCP. The server answers older HTTP clients one request at a time and has no way to ask them anything, so for those the draft is the only check, and with `TELEGRAM_REQUIRE_HUMAN_CONFIRM=1` they cannot send at all. Over stdio the prompt works with both.

Every write is logged to stderr as one line with the tool, the chat id, and the message id. The text is not logged.

## Chats the server will not read

Three chats hold credentials, and the server never reads them. It will not search them, forward from them, or write to them either, whichever way the chat is named. No setting turns this off.

| Chat | Id | What it holds |
| --- | --- | --- |
| Telegram's service chat | `777000` | login codes for your account |
| Verification Codes | `489000` | codes that other services send through Telegram |
| BotFather | `93372553` | the tokens of your bots |

This covers those three chats only. A code or a token that someone pasted or forwarded into another chat is read like any other message.

Add your own with `TELEGRAM_CHAT_DENYLIST`, a comma separated list of `@usernames` and numeric ids. Copy numeric ids exactly as `list_dialogs` shows them, including the leading `-100` on channels and supergroups.

- A blocked chat still appears in `list_dialogs` and `list_unread`, marked `restricted`, with its unread count and no message preview.
- Hits from blocked chats are dropped from global search. A page can therefore come back shorter than its limit and still carry a `next_cursor`. The cursor is encrypted, so it does not show which chat or message the dropped hit was. Cursors stop working when the server restarts; start the list or search again without one.
- Entries are matched on the chat's id, so listing a username also blocks its numeric id. A numeric entry is matched on its digits, so it blocks the chat however the id is written, with or without the sign and the `-100`.
- Reads are also checked on the way out. A page of messages that comes from a blocked chat is refused, whatever name or number led to it.
- If a `@username` entry does not match any chat, the server refuses to read at all until you correct it. A numeric entry cannot be checked that way, and a mistyped number blocks nothing. After you add one, look for `restricted` on that chat in `list_dialogs`.

The deny list keeps login codes and bot tokens out of the agent's context. It does not replace a Two-Step Verification password, which is what stops someone who does get hold of a code.

## Skills

Generic instructions for the agent, with no personal chats or account details:

- `telegram-user-account` — when to call which tool, and how to handle auth and flood waits.
- `summarize-unread` — digest unread chats without sending.
- `draft-and-send` — show a draft, then send only after an explicit yes.
- `search-telegram-history` — search one chat or the whole account and page the results.

A short always-on rule in `rules/telegram-account-safety.mdc` repeats the confirmation requirement.

## Advanced: create a session in a terminal

1. Open [my.telegram.org/apps](https://my.telegram.org/apps) while logged into the Telegram account you want to connect. Create an application and copy the numeric **api_id** and the **api_hash**. This is a user application, not a bot token from BotFather.
2. Install and log in from this directory. The interactive script prompts for the phone, the login code, and the two-factor password only if Telegram asks. It can also prompt for an email if Telegram asks for one on a new sign-in.

```bash
npm ci
export TELEGRAM_API_ID="123456"
export TELEGRAM_API_HASH="your-api-hash"
npm run login
```

In interactive mode, stdout prints only the session string. Everything else goes to stderr. Do not pass the hash, the code, or the password as command-line arguments. You can also set `TELEGRAM_PHONE`, `TELEGRAM_CODE`, and, only when the account has a password, `TELEGRAM_2FA_PASSWORD`. Unset those after the script finishes.

A value taken from one of those variables is tried once. If Telegram rejects it, the login stops, because sending the same value again cannot succeed. A value you type gets three attempts. A flood wait ends the login in either case and prints how long to wait.

Non-interactive file mode never prints the session. Set the api id, api hash, and phone, plus a code file and an output path. The script asks Telegram to send the login code, then polls until `TELEGRAM_CODE_FILE` contains it. If the account has a two-factor password, set `TELEGRAM_PASSWORD_FILE` as well. The StringSession is written to `TELEGRAM_SESSION_OUT` with mode `600`.

Keep the three files in a directory that only you can use. The script refuses a code or password file that other users can read. It never writes the session through a file or link that someone else placed at the output path.

```bash
umask 077
dir="$(mktemp -d)"
echo "$dir"
export TELEGRAM_API_ID="123456"
export TELEGRAM_API_HASH="your-api-hash"
export TELEGRAM_PHONE="+15551212"
export TELEGRAM_CODE_FILE="$dir/code"
export TELEGRAM_PASSWORD_FILE="$dir/password"   # only if 2FA is enabled
export TELEGRAM_SESSION_OUT="$dir/session"
npm run login
```

In a second terminal, set `dir` to the directory that was printed, then:

```bash
umask 077
# after Telegram sends the code:
printf '%s\n' '12345' > "$dir/code"
# if Telegram asks for the password, type it here so it stays out of shell history:
read -rs password && printf '%s\n' "$password" > "$dir/password" && unset password
```

The code file must be absent or empty when the login starts. A code left over from an earlier run would be sent straight away and rejected.

The login stops at the first failure instead of retrying. That covers a rejected code or password, a flood wait, a password that is needed with no `TELEGRAM_PASSWORD_FILE` set, and the wait for a file running out. The wait is three minutes by default (`TELEGRAM_LOGIN_TIMEOUT_MS`). Fix the cause and run the login again.

Delete the code and password files after login. Copy the session file into your secret store, then delete the directory.

Login uses the same `TELEGRAM_TRANSPORT` setting as the server, described below. On a network that intercepts raw MTProto, set `TELEGRAM_TRANSPORT=websocket` before `npm run login`.

Put the three values in a secret store:

```bash
TELEGRAM_API_ID
TELEGRAM_API_HASH
TELEGRAM_STRING_SESSION
```

teleproto reads a legacy GramJS or Telethon StringSession and saves new sessions in its own version-prefixed form. Either form works with this server. The login client identifies itself as **Telegram User MCP** in Telegram's active sessions, so you can recognize it and log it out.

The process never writes these values to logs. Error text is scrubbed if a secret would otherwise appear. Logs go to stderr because stdout is the MCP protocol stream.

## Run over stdio

```bash
npm run build
npm start
```

`npm start` speaks MCP on stdin and stdout. A host such as Cursor or a Grok Bot cloud computer should launch `node bin/start.mjs` (or `node dist/index.js` after a build) with the three variables in the environment. On first launch, `bin/start.mjs` runs `npm ci --ignore-scripts` and `npm run build` if `dist/` is missing. It keeps their output off stdout, and it does not pass the Telegram variables to either step. Set `TELEGRAM_MCP_SKIP_INSTALL=1` to fail instead of installing. Build once yourself if you do not want the first tool call to wait on npm.

`dist/` is not tracked by git, so a copy of the plugin that was updated in place still holds the build from before the update. `bin/start.mjs` does not start that build. When it builds, it records a digest of `src/`, `tsconfig.json`, `package.json`, and `package-lock.json`. On every later launch it compares their contents with that record and rebuilds when they differ, running `npm ci --ignore-scripts` first when the lockfile changed. It also reinstalls and rebuilds when the build came from a different version than `package.json` names. With `TELEGRAM_MCP_SKIP_INSTALL=1` it exits with an error instead of starting the old build.

A build you made yourself with `npm run build` has no such record, so for that build the launcher goes by file dates: it counts as current when nothing it is compiled from is newer than it. Two things follow. A copy of a hand-made build that did not keep the file dates looks out of date, and is rebuilt, or refused under `TELEGRAM_MCP_SKIP_INSTALL=1`. An update that keeps older file dates and the same version is not noticed. Run the build again after a copy or an update like that.

`npm start` and the Docker image do not go through the launcher: after an update, run `npm ci && npm run build`, or `docker compose up --build`.

Optional pacing:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TELEGRAM_MIN_INTERVAL_MS` | `400` | Minimum gap between Telegram calls. |
| `TELEGRAM_FLOOD_RETRY_MAX_SECONDS` | `3` | A `FloodWait` or slow-mode wait this short is slept once and retried. Longer waits return `FLOOD_WAIT` and `retry_after_seconds`. |
| `TELEGRAM_DIALOG_SCAN_CAP` | `200` | Dialogs scanned by unread listing and title search. Maximum `500`. |

The client sets GramJS-style `floodSleepThreshold` to `0`, so the library does not hide a long wait inside the tool call.

### How the process reaches Telegram

`TELEGRAM_TRANSPORT` is `tcp` or `websocket`. The default is `tcp`.

| Value | Behavior |
| --- | --- |
| `tcp` | Direct MTProto over TCP, which is what Telegram's own clients use. If that handshake is rejected the way an intercepting proxy rejects it (`Invalid intermediate packet length`), the process disconnects and tries once over WebSocket. The TCP probe makes two attempts, then gives up on that socket. |
| `websocket` | Secure WebSocket only. Use this when TCP port 443 is intercepted and you do not want to wait for the probe. |

The login script reads the same variable. A rejected TCP handshake falls back only before the login code is requested, so a bad code is not sent again over the other transport.

## Run over HTTP

```bash
export TELEGRAM_MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
TELEGRAM_MCP_TRANSPORT=http \
TELEGRAM_MCP_HOST=127.0.0.1 \
TELEGRAM_MCP_PORT=8787 \
npm start
```

- `GET /health` returns `{"ok":true}` and does not need the bearer token.
- `POST /mcp` is the Streamable HTTP MCP endpoint.
- Every bind requires `TELEGRAM_MCP_AUTH_TOKEN` of at least 32 characters, `127.0.0.1` included. A loopback port is open to every local process and user, and to a reverse proxy running on the same host. Clients send `Authorization: Bearer <token>`.
- Loopback binds also check the `Host` and `Origin` headers so a browser page cannot use DNS rebinding against the local port. Requests with no `Origin` are allowed.
- Put a TLS reverse proxy in front of any non-local deployment. This server does not terminate TLS.
- The token gives its holder everything the tools give: the account's chats, and its sends when sending is on. With `TELEGRAM_ENABLE_LOGIN_TOOLS=1` it also lets them log the account out and start a login, since an HTTP client answers the server's questions itself. They can sign in to the account on record and to no other. Keep that switch off on a server anyone else can reach, and turn it on only for as long as it takes to sign in.

Point an MCP client at `http://127.0.0.1:8787/mcp`.

### Docker

`compose.yaml` publishes the port on loopback only and refuses to start until `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_MCP_AUTH_TOKEN` are set. The token is required on every bind, including loopback, and must be at least 32 characters. `TELEGRAM_STRING_SESSION` can be empty: start once with `TELEGRAM_ENABLE_LOGIN_TOOLS=1`, sign in with the login tools, and start again without it. A client that shows the server's questions needs nothing more. One that does not also needs `TELEGRAM_LOGIN_WITHOUT_PROMPT=1` for that one start, and then signs in by QR code. The session is stored in the `telegram-user-data` volume at `/data`. The image runs as a non-root user and creates `/data` owned by that user. Secrets are runtime environment variables, not image build arguments. The optional sending and deny-list variables are passed through when you set them.

```bash
export TELEGRAM_API_ID="123456"
export TELEGRAM_API_HASH="your-api-hash"
export TELEGRAM_STRING_SESSION="your-session"
export TELEGRAM_MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
docker compose up --build
```

The MCP URL on the host is `http://127.0.0.1:8787/mcp`.

## Plugin format

**Assumption:** Grok Bot's Connect apps install Cursor Marketplace plugins. This repo follows that Cursor plugin layout, documented at [cursor.com/docs/reference/plugins](https://cursor.com/docs/reference/plugins):

```text
.cursor-plugin/plugin.json    manifest, including secret variable names
mcp.json                      stdio server command
skills/*/SKILL.md             agent skills
rules/*.mdc                   safety rule
assets/logo.svg
```

`mcp.json` starts `node ${CURSOR_PLUGIN_ROOT}/bin/start.mjs` and passes `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_STRING_SESSION`, `TELEGRAM_DATA_DIR`, and `TELEGRAM_TRANSPORT` from the plugin setup fields. The manifest declares those names under `variables`. None of them are required, so the plugin can start signed out. Paste the api id and api hash into setup when you have them, and leave the session empty to sign in from the chat. `TELEGRAM_ENABLE_LOGIN_TOOLS`, `TELEGRAM_LOGIN_WITHOUT_PROMPT`, `TELEGRAM_LOGIN_SECRETS_IN_CHAT` and `TELEGRAM_ACCOUNT_ID` are declared and passed the same way. The tools that sign in exist only when the first is `1`. `TELEGRAM_TRANSPORT` defaults to `tcp`; leave it blank or set `websocket` when direct TCP is intercepted. The optional sending and deny-list variables (`TELEGRAM_ENABLE_WRITES`, `TELEGRAM_SEND_ALLOWLIST`, `TELEGRAM_MAX_SENDS_PER_HOUR`, `TELEGRAM_REQUIRE_HUMAN_CONFIRM`, `TELEGRAM_CHAT_DENYLIST`) are declared and passed the same way. Left blank, sending stays off. The values are not in the repo. In Cursor they are set under Plugins, Configure.

A second manifest is included for the Grok Build plugin directory, which looks for `plugin.json`, then `.grok-plugin/plugin.json`, and loads MCP config from `.mcp.json`:

```text
.grok-plugin/plugin.json
.mcp.json
```

`.mcp.json` starts `node ${GROK_PLUGIN_ROOT}/bin/start.mjs`. Grok Build replaces `${GROK_PLUGIN_ROOT}` with the directory the plugin is installed in. The path has to be absolute: Grok Build reads a `cwd` from this file and then drops it, so the server is not given the plugin directory to start in. A relative `bin/start.mjs` is then looked up wherever the server does start, and if that is the project that is open, a script of that name there is started with the Telegram session in its environment. If a marketplace accepts only one of these trees, use the Cursor manifest for Grok Bot and the Cursor Marketplace.

There is no root `plugin.json`. Cursor would treat that as an Agent Plugin manifest and might ignore `.cursor-plugin/plugin.json`.

### Submit it

1. The public repository is https://github.com/pewpewgogo/grokbot-telegram. Do not commit `.env` or a session string.
2. For the Cursor Marketplace, and therefore Grok Bot Connect apps, submit the repository at [cursor.com/marketplace/publish](https://cursor.com/marketplace/publish). The checklist there asks for a valid manifest, a description, a logo in the repo, a README, and every `${VAR}` in `mcp.json` declared under `variables`.
3. A form that asks for an MCP server URL wants a hosted one, from the Docker service behind TLS. The server holds one Telegram session, and everyone who has the URL and its token uses that account: its chats, its contacts, and its sends when those are on. Give a reviewer a server signed in to a test account, never your own, and stop it after the review. It is not a way to offer the plugin to other people, who each need their own server and their own session. The SpaceXAI plugin form is the other public route that lists Grok Bot; it asks for a public GitHub repository or an MCP URL, plus a logo URL and testing steps. Use the same publisher terms that form links.
4. For the Grok Build catalog, vendor or reference this repo from [github.com/xai-org/plugin-marketplace](https://github.com/xai-org/plugin-marketplace) and point the marketplace entry at this plugin. That catalog uses the `.grok-plugin` files above.

Try it after install by asking the bot who the connected Telegram account is (`get_me`), then for a summary of unread chats. With sending turned on, a send should stop on a draft until you confirm the text.

## Development

Node.js 22 or newer.

```bash
npm ci
npm test
npm run build
```

Tests call the tool handlers with a fake Telegram gateway, plus tests for config, flood-wait mapping, cursors, the HTTP health and auth gate, the deny list, the send limits, the login helpers, and the confirmation prompt over a real MCP connection. The login tools are tested the same way, through a real MCP connection to the whole server with a pretend Telegram behind it (`tests/login-rig.ts`). They do not log in and they do not open a network connection to Telegram.

## Limits

The server will not delete messages, leave or join chats, import contacts, or send one message to many recipients. It sends nothing until sending is turned on, and then only to allowlisted chats, at most `TELEGRAM_MAX_SENDS_PER_HOUR` times an hour. Each message body returned to the agent is capped at 4000 characters. Sends are capped at Telegram's 4096-character text limit. Page sizes are 1 to 100.
