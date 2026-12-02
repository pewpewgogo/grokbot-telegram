import bigInt from "big-integer";
import { Api, TelegramClient } from "teleproto";
import type { AppConfig } from "../config.js";
import type {
  AccountProfile,
  ChannelPostsQuery,
  ChatInfo,
  ChatKind,
  ClosableGateway,
  ContactPage,
  ContactSummary,
  DialogFolder,
  DialogPage,
  DialogSummary,
  ForwardedMessage,
  ForwardInput,
  ListContactsQuery,
  ListDialogsQuery,
  ListUnreadQuery,
  MarkReadInput,
  MarkReadResult,
  MessagePage,
  ReadMessagesQuery,
  ResolvedPeer,
  SearchMessagesQuery,
  SendMessageInput,
  SentMessage,
  TelegramGateway,
} from "../domain.js";
import { mapUnknownError, TelegramToolError } from "../errors.js";
import {
  dialogKind,
  indexPeerNames,
  peerId,
  peerStorageId,
  peerTitle,
  previewFromMessage,
  summarizeMessage,
  type NamedPeer,
  type RawMessage,
} from "../map.js";
import { decodeCursor, encodeCursor, requireCursorKind } from "../paging.js";
import { redactSecrets } from "../redact.js";
import { messageRevision } from "../revision.js";
import { MinInterval, withFloodRetry } from "../rate-limit.js";
import { log } from "../logger.js";
import { openMtprotoClient } from "./client.js";

type MessageBag = {
  className?: string;
  messages?: RawMessage[];
  chats?: NamedPeer[];
  users?: NamedPeer[];
  nextRate?: number;
};

type DialogRow = {
  id?: { toString(): string };
  title?: string;
  name?: string;
  unreadCount: number;
  unreadMentionsCount: number;
  pinned: boolean;
  archived: boolean;
  isUser: boolean;
  isGroup: boolean;
  isChannel: boolean;
  date?: number;
  message?: RawMessage;
  entity?: NamedPeer;
};

export interface GatewayCredentials {
  apiId: number;
  apiHash: string;
  stringSession: string;
}

const NOT_SIGNED_IN =
  "No Telegram session is stored on this machine yet. Call login_status and follow the setup steps. A StringSession in TELEGRAM_STRING_SESSION still works.";

export class MtprotoGateway implements TelegramGateway {
  private constructor(
    private readonly client: TelegramClient,
    private readonly pace: MinInterval,
    private readonly floodRetryMaxSeconds: number,
    private readonly dialogScanCap: number,
    private readonly secrets: () => readonly string[],
  ) {}

  static async connect(
    config: AppConfig,
    credentials: GatewayCredentials,
    secrets: () => readonly string[],
  ): Promise<MtprotoGateway> {
    let client: TelegramClient | undefined;
    try {
      const opened = await openMtprotoClient(
        { ...credentials, mtproto: config.mtproto },
        (next) => next.connect(),
        (message) => log("info", message, { mtproto: "websocket" }, secrets()),
      );
      client = opened.client;
      const gateway = new MtprotoGateway(
        client,
        new MinInterval(config.minIntervalMs),
        config.floodRetryMaxSeconds,
        config.dialogScanCap,
        secrets,
      );
      client.setParseMode(undefined);
      const authorized = await gateway.guard(() => opened.client.checkAuthorization());
      if (!authorized) {
        throw new TelegramToolError(
          "AUTH",
          "The Telegram session is not authorized. Create a StringSession with npm run login, or call login_status to see whether this machine can sign in from the chat.",
        );
      }
      return gateway;
    } catch (err) {
      await client?.disconnect().catch(() => undefined);
      const mapped = err instanceof TelegramToolError ? err : mapUnknownError(err);
      throw new TelegramToolError(mapped.code, redactSecrets(mapped.message, secrets()), {
        ...(mapped.retryAfterSeconds !== undefined ? { retryAfterSeconds: mapped.retryAfterSeconds } : {}),
        cause: err,
      });
    }
  }

  async close(): Promise<void> {
    await this.client.disconnect();
  }

  /** Revokes this auth key on Telegram. The caller closes the socket afterwards. */
  async logOut(): Promise<void> {
    await this.guard(() => this.client.invoke(new Api.auth.LogOut()));
  }

  async getMe(): Promise<AccountProfile> {
    const me = await this.guard(() => this.client.getMe());
    return {
      id: String(me.id),
      ...(me.firstName ? { first_name: me.firstName } : {}),
      ...(me.lastName ? { last_name: me.lastName } : {}),
      ...(me.username ? { username: me.username } : {}),
      bot: Boolean(me.bot),
      premium: Boolean(me.premium),
    };
  }

  async listDialogs(query: ListDialogsQuery): Promise<DialogPage> {
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    if (cursor) requireCursorKind(cursor, "dialogs");
    const dialogs = await this.guard(() =>
      this.client.getDialogs({
        limit: query.query ? this.dialogScanCap : query.limit,
        ...(cursor?.offsetDate !== undefined ? { offsetDate: cursor.offsetDate } : {}),
        ...(cursor?.offsetId !== undefined ? { offsetId: cursor.offsetId } : {}),
        ...folderArgs(query.folder),
      }),
    );
    const mapped = dialogs.map((dialog) => mapDialog(toDialogRow(dialog)));
    const filtered = query.query
      ? mapped.filter((dialog) => titleMatches(dialog, query.query))
      : mapped;
    const page = filtered.slice(0, query.limit);
    const last = dialogs.at(-1);
    const next = query.query || !last ? undefined : dialogCursor(toDialogRow(last), dialogs.length >= query.limit);
    return {
      dialogs: page,
      ...(next ? { next_cursor: next } : {}),
      scanned: dialogs.length,
      truncated: Boolean(query.query) && (filtered.length > page.length || dialogs.length >= this.dialogScanCap),
    };
  }

  async listUnread(query: ListUnreadQuery): Promise<DialogPage> {
    const dialogs = await this.guard(() =>
      this.client.getDialogs({
        limit: this.dialogScanCap,
        ...folderArgs(query.folder),
      }),
    );
    const unread = dialogs
      .filter((dialog) => dialog.unreadCount > 0 || dialog.unreadMentionsCount > 0)
      .map((dialog) => mapDialog(toDialogRow(dialog)));
    return {
      dialogs: unread.slice(0, query.limit),
      scanned: dialogs.length,
      truncated: unread.length > query.limit || dialogs.length >= this.dialogScanCap,
    };
  }

  async readMessages(query: ReadMessagesQuery): Promise<MessagePage> {
    const offsetId = resolveOffset(query.cursor, query.offset_id, "messages");
    const messages = await this.guard(() =>
      this.client.getMessages(toEntity(query.chat), {
        limit: query.limit,
        ...(offsetId !== undefined ? { offsetId } : {}),
      }),
    );
    return pageFromMessages(messages as readonly RawMessage[], query.limit, "messages", query.revisions === true);
  }

  async searchMessages(query: SearchMessagesQuery): Promise<MessagePage> {
    if (query.chat) {
      const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
      if (cursor) requireCursorKind(cursor, "chat-search");
      const result = await this.guard(() =>
        this.client.invoke(
          new Api.messages.Search({
            peer: toEntity(query.chat as string),
            q: query.query,
            filter: new Api.InputMessagesFilterEmpty(),
            minDate: 0,
            maxDate: 0,
            offsetId: cursor?.offsetId ?? 0,
            addOffset: 0,
            limit: query.limit,
            maxId: 0,
            minId: 0,
            hash: bigInt.zero,
          }),
        ),
      );
      return pageFromBag(result as MessageBag, query.limit, "chat-search");
    }

    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    if (cursor) requireCursorKind(cursor, "global-search");
    const result = await this.guard(() =>
      this.client.invoke(
        new Api.messages.SearchGlobal({
          q: query.query,
          filter: new Api.InputMessagesFilterEmpty(),
          minDate: 0,
          maxDate: 0,
          offsetRate: cursor?.offsetRate ?? 0,
          offsetPeer: cursor?.offsetPeer ? toEntity(cursor.offsetPeer) : new Api.InputPeerEmpty(),
          offsetId: cursor?.offsetId ?? 0,
          limit: query.limit,
        }),
      ),
    );
    return pageFromBag(result as MessageBag, query.limit, "global-search");
  }

  async getChatInfo(chat: string): Promise<ChatInfo> {
    const entity = await this.guard(() => this.client.getEntity(toEntity(chat)));
    return chatInfoFromEntity(entity);
  }

  async listContacts(query: ListContactsQuery): Promise<ContactPage> {
    const result = await this.guard(() => this.client.invoke(new Api.contacts.GetContacts({ hash: bigInt.zero })));
    if (result.className !== "contacts.Contacts") return { contacts: [], truncated: false };
    const contacts: ContactSummary[] = [];
    for (const user of result.users) {
      if (user.className !== "User") continue;
      const summary = contactFromUser(user);
      if (!summary) continue;
      if (query.query && !contactMatches(summary, query.query)) continue;
      contacts.push(summary);
    }
    return {
      contacts: contacts.slice(0, query.limit),
      truncated: contacts.length > query.limit,
    };
  }

  async resolveUsername(username: string): Promise<ResolvedPeer> {
    const result = await this.guard(() =>
      this.client.invoke(new Api.contacts.ResolveUsername({ username: username.replace(/^@/, "") })),
    );
    const peers = [...result.users, ...result.chats];
    const peerKey = peerId(result.peer);
    const match = peers.find((peer) => peerStorageId(peer) === peerKey) ?? peers[0];
    if (!match) {
      throw new TelegramToolError("NOT_FOUND", "Telegram resolved that username but returned no profile.");
    }
    const info = chatInfoFromEntity(match);
    return {
      id: info.id,
      kind: info.kind,
      title: info.title,
      ...(info.username ? { username: info.username } : {}),
    };
  }

  async sendMessage(input: SendMessageInput): Promise<SentMessage> {
    const sent = await this.guard(() =>
      this.client.sendMessage(toEntity(input.chat), {
        message: input.text,
        ...(input.reply_to !== undefined ? { replyTo: input.reply_to } : {}),
        ...(input.parse_mode === "md" ? { parseMode: "md" as const } : {}),
        ...(input.parse_mode === "html" ? { parseMode: "html" as const } : {}),
      }),
    );
    return {
      id: sent.id,
      chat: input.chat,
      text: input.text,
      ...(input.reply_to !== undefined ? { reply_to: input.reply_to } : {}),
    };
  }

  async markRead(input: MarkReadInput): Promise<MarkReadResult> {
    await this.guard(() => this.client.markAsRead(toEntity(input.chat), input.max_id));
    return {
      chat: input.chat,
      marked: true,
      ...(input.max_id !== undefined ? { max_id: input.max_id } : {}),
    };
  }

  async forwardMessage(input: ForwardInput): Promise<ForwardedMessage> {
    const forwarded = await this.guard(() =>
      this.client.forwardMessages(toEntity(input.to_chat), {
        messages: [input.message_id],
        fromPeer: toEntity(input.from_chat),
      }),
    );
    const first = forwarded[0];
    if (!first) {
      throw new TelegramToolError("TELEGRAM", "Telegram did not return the forwarded message.");
    }
    return {
      id: first.id,
      from_chat: input.from_chat,
      to_chat: input.to_chat,
      message_id: input.message_id,
    };
  }

  async getChannelPosts(query: ChannelPostsQuery): Promise<MessagePage> {
    const entity = await this.guard(() => this.client.getEntity(toEntity(query.channel)));
    if (entity.className !== "Channel" || (!entity.broadcast && !entity.megagroup)) {
      throw new TelegramToolError(
        "NOT_A_CHANNEL",
        "That chat is not a channel or supergroup. Use read_messages for private chats and basic groups.",
      );
    }
    const offsetId = resolveOffset(query.cursor, query.offset_id, "posts");
    const messages = await this.guard(() =>
      this.client.getMessages(entity, {
        limit: query.limit,
        ...(offsetId !== undefined ? { offsetId } : {}),
      }),
    );
    return pageFromMessages(messages as readonly RawMessage[], query.limit, "posts");
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    await this.pace.wait();
    try {
      return await withFloodRetry(fn, { maxAutoWaitSeconds: this.floodRetryMaxSeconds });
    } catch (err) {
      throw this.asToolError(err);
    }
  }

  private asToolError(err: unknown): TelegramToolError {
    const mapped = err instanceof TelegramToolError ? err : mapUnknownError(err);
    return new TelegramToolError(mapped.code, redactSecrets(mapped.message, this.secrets()), {
      ...(mapped.retryAfterSeconds !== undefined ? { retryAfterSeconds: mapped.retryAfterSeconds } : {}),
      cause: err,
    });
  }
}

export interface SessionGateway extends ClosableGateway {
  logOut(): Promise<void>;
}

/**
 * One Telegram connection at a time. Login uses a separate empty session and
 * must disconnect that client before this gateway connects with the new auth
 * key, otherwise Telegram answers AUTH_KEY_DUPLICATED.
 */
export function openGateway(
  config: AppConfig,
  credentials: () => GatewayCredentials | undefined,
  secrets: () => readonly string[],
): SessionGateway {
  let pending: Promise<MtprotoGateway> | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const open = (): Promise<MtprotoGateway> => {
    pending ??= (async () => {
      const current = credentials();
      if (!current) throw new TelegramToolError("AUTH", NOT_SIGNED_IN);
      return MtprotoGateway.connect(config, current, secrets);
    })().catch((err: unknown) => {
      pending = undefined;
      throw err;
    });
    return pending;
  };
  const use = <T>(fn: (gateway: MtprotoGateway) => Promise<T>): Promise<T> => exclusive(() => open().then(fn));
  const shutdown = async (): Promise<void> => {
    const current = pending;
    pending = undefined;
    if (!current) return;
    const gateway = await current.catch(() => undefined);
    await gateway?.close().catch(() => undefined);
  };
  return {
    getMe: () => use((gateway) => gateway.getMe()),
    listDialogs: (query) => use((gateway) => gateway.listDialogs(query)),
    listUnread: (query) => use((gateway) => gateway.listUnread(query)),
    readMessages: (query) => use((gateway) => gateway.readMessages(query)),
    searchMessages: (query) => use((gateway) => gateway.searchMessages(query)),
    getChatInfo: (chat) => use((gateway) => gateway.getChatInfo(chat)),
    listContacts: (query) => use((gateway) => gateway.listContacts(query)),
    resolveUsername: (username) => use((gateway) => gateway.resolveUsername(username)),
    sendMessage: (input) => use((gateway) => gateway.sendMessage(input)),
    markRead: (input) => use((gateway) => gateway.markRead(input)),
    forwardMessage: (input) => use((gateway) => gateway.forwardMessage(input)),
    getChannelPosts: (query) => use((gateway) => gateway.getChannelPosts(query)),
    close: () => exclusive(shutdown),
    logOut: () =>
      exclusive(async () => {
        if (!credentials()) return;
        try {
          const gateway = await open();
          await gateway.logOut();
        } finally {
          await shutdown();
        }
      }),
  };
}

function folderArgs(folder: DialogFolder): { archived?: boolean } {
  switch (folder) {
    case "all":
      return {};
    case "main":
      return { archived: false };
    case "archived":
      return { archived: true };
    default: {
      const unreachable: never = folder;
      return unreachable;
    }
  }
}

function titleMatches(dialog: DialogSummary, query: string | undefined): boolean {
  if (!query) return false;
  const needle = query.trim().toLowerCase();
  return dialog.title.toLowerCase().includes(needle) || (dialog.username?.toLowerCase().includes(needle) ?? false);
}

function dialogCursor(dialog: DialogRow | undefined, fullPage: boolean): string | undefined {
  if (!fullPage || !dialog || dialog.date === undefined) return undefined;
  return encodeCursor({
    kind: "dialogs",
    offsetDate: dialog.date,
    offsetId: dialog.message?.id ?? 0,
  });
}

function toDialogRow(dialog: {
  id?: { toString(): string };
  title?: string;
  name?: string;
  unreadCount: number;
  unreadMentionsCount: number;
  pinned: boolean;
  archived: boolean;
  isUser: boolean;
  isGroup: boolean;
  isChannel: boolean;
  date?: number;
  message?: { id?: number; date?: number; message?: string; out?: boolean };
  entity?: { className?: string; username?: string };
}): DialogRow {
  const message = dialog.message
    ? {
        className: "Message",
        id: dialog.message.id,
        date: dialog.message.date ?? dialog.date,
        message: dialog.message.message,
        out: dialog.message.out,
      }
    : undefined;
  return {
    id: dialog.id,
    title: dialog.title,
    name: dialog.name,
    unreadCount: dialog.unreadCount,
    unreadMentionsCount: dialog.unreadMentionsCount,
    pinned: dialog.pinned,
    archived: dialog.archived,
    isUser: dialog.isUser,
    isGroup: dialog.isGroup,
    isChannel: dialog.isChannel,
    ...(dialog.date !== undefined ? { date: dialog.date } : {}),
    ...(dialog.entity ? { entity: { className: dialog.entity.className, username: dialog.entity.username } } : {}),
    ...(message ? { message } : {}),
  };
}

function mapDialog(dialog: DialogRow): DialogSummary {
  const preview = dialog.message ? previewFromMessage(dialog.message) : undefined;
  return {
    id: dialog.id ? String(dialog.id) : "",
    title: dialog.title || dialog.name || "Untitled",
    kind: dialogKind(dialog),
    unread_count: dialog.unreadCount,
    unread_mentions: dialog.unreadMentionsCount,
    pinned: dialog.pinned,
    archived: dialog.archived,
    ...(dialog.entity?.username ? { username: dialog.entity.username } : {}),
    ...(preview ? { last_message: preview } : {}),
  };
}

function resolveOffset(cursor: string | undefined, offsetId: number | undefined, kind: string): number | undefined {
  if (!cursor) return offsetId;
  const fields = decodeCursor(cursor);
  requireCursorKind(fields, kind);
  if (fields.offsetId === undefined) {
    throw new TelegramToolError(
      "INVALID_CURSOR",
      "That paging cursor is missing an offset. Call the tool again without a cursor.",
    );
  }
  return fields.offsetId;
}

function pageFromMessages(
  messages: readonly RawMessage[],
  limit: number,
  kind: string,
  revisions = false,
): MessagePage {
  const summaries = messages.flatMap((message) => {
    const summary = summarizeMessage(message);
    if (!summary) return [];
    // Taken here, from the message as the library returned it. The summary has
    // already dropped most of what the digest covers.
    if (revisions) summary.revision = messageRevision(message);
    return [summary];
  });
  const last = summaries.at(-1);
  const next = summaries.length >= limit && last ? encodeCursor({ kind, offsetId: last.id }) : undefined;
  return {
    messages: summaries,
    ...(next ? { next_cursor: next } : {}),
  };
}

function pageFromBag(result: MessageBag, limit: number, kind: "chat-search" | "global-search"): MessagePage {
  const messages = result.messages ?? [];
  const names = indexPeerNames([...(result.users ?? []), ...(result.chats ?? [])]);
  const summaries = messages.flatMap((message) => {
    const summary = summarizeMessage(message, { names });
    return summary ? [summary] : [];
  });
  const last = messages.at(-1);
  const next = summaries.length >= limit && last ? searchCursor(kind, last, result.nextRate) : undefined;
  return {
    messages: summaries,
    ...(next ? { next_cursor: next } : {}),
  };
}

function searchCursor(
  kind: "chat-search" | "global-search",
  last: RawMessage,
  nextRate: number | undefined,
): string | undefined {
  if (typeof last.id !== "number") return undefined;
  if (kind === "chat-search") return encodeCursor({ kind, offsetId: last.id });
  const peer = peerId(last.peerId);
  if (nextRate === undefined || !peer) return undefined;
  return encodeCursor({ kind, offsetId: last.id, offsetRate: nextRate, offsetPeer: peer });
}

function toEntity(chat: string): string | number {
  if (chat === "me" || chat === "self") return "me";
  if (/^-?\d+$/.test(chat)) {
    const value = Number(chat);
    if (Number.isSafeInteger(value)) return value;
  }
  return chat.replace(/^@/, "");
}

function chatInfoFromEntity(entity: NamedPeer): ChatInfo {
  const id = peerStorageId(entity);
  const title = peerTitle(entity);
  if (!id || !title) {
    throw new TelegramToolError("NOT_FOUND", "Telegram returned a chat without an id or title.");
  }
  return {
    id,
    kind: chatKind(entity),
    title,
    ...(entity.username ? { username: entity.username } : {}),
    ...(entity.bot !== undefined ? { bot: Boolean(entity.bot) } : {}),
    ...(entity.verified !== undefined ? { verified: Boolean(entity.verified) } : {}),
    ...(entity.participantsCount !== undefined ? { participants_count: entity.participantsCount } : {}),
    ...(entity.broadcast !== undefined ? { broadcast: Boolean(entity.broadcast) } : {}),
  };
}

function chatKind(entity: NamedPeer): ChatKind {
  switch (entity.className) {
    case "User":
      return "user";
    case "Chat":
    case "ChatForbidden":
      return "group";
    case "Channel":
    case "ChannelForbidden":
      return entity.megagroup ? "supergroup" : "channel";
    default:
      throw new TelegramToolError("NOT_FOUND", "Telegram returned an unsupported chat type.");
  }
}

function contactFromUser(user: NamedPeer): ContactSummary | undefined {
  const id = peerStorageId(user);
  if (!id) return undefined;
  return {
    id,
    ...(user.firstName ? { first_name: user.firstName } : {}),
    ...(user.lastName ? { last_name: user.lastName } : {}),
    ...(user.username ? { username: user.username } : {}),
    ...(user.phone ? { phone: user.phone } : {}),
    bot: Boolean(user.bot),
    mutual: Boolean(user.mutualContact),
  };
}

function contactMatches(contact: ContactSummary, query: string): boolean {
  const haystack = [contact.first_name, contact.last_name, contact.username, contact.phone]
    .filter((part) => part && part.trim())
    .join(" ")
    .toLowerCase();
  return haystack.includes(query.trim().toLowerCase());
}
