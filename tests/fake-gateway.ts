import type { ChatInfo, ClosableGateway, MessageSummary } from "../src/domain.ts";
import { TelegramToolError } from "../src/errors.ts";

const ADA: ChatInfo = { id: "7", kind: "user", title: "Ada Lovelace" };
const GRACE: ChatInfo = { id: "9", kind: "user", title: "Grace Hopper", username: "grace_hopper" };
const NEWS: ChatInfo = { id: "-1005", kind: "channel", title: "Team News", username: "team_news" };
const SERVICE: ChatInfo = { id: "777000", kind: "user", title: "Telegram" };
const BOTFATHER: ChatInfo = { id: "93372553", kind: "user", title: "BotFather", username: "BotFather", bot: true };

const BY_ID = new Map([ADA, GRACE, NEWS, SERVICE, BOTFATHER].map((chat) => [chat.id, chat]));
const BY_USERNAME = new Map(
  [GRACE, NEWS, BOTFATHER].map((chat) => [chat.username?.toLowerCase() ?? "", chat]),
);

function message(id: number, text: string, extra: Partial<MessageSummary> = {}): MessageSummary {
  return { id, text, truncated: false, outgoing: false, forwarded: false, media: "none", ...extra };
}

const MESSAGES = new Map<string, MessageSummary[]>([
  ["7", [message(12, "note to self", { sender_name: "Ada Lovelace", date: "2026-11-30T10:00:00.000Z" })]],
  ["9", [message(40, "lunch on friday?", { sender_name: "Grace Hopper" }), message(41, "", { media: "photo" })]],
  ["777000", [message(1, "Login code: 12345. Do not give this code to anyone.")]],
]);

/**
 * Resolves a chat reference the way the real client does: `me` and `self` are the
 * account itself, digits are an id with leading zeros ignored, anything else is a
 * username with or without the @ and in any case.
 */
function lookup(reference: string): ChatInfo {
  const found =
    reference === "me" || reference === "self"
      ? ADA
      : /^-?\d+$/.test(reference)
        ? BY_ID.get(BigInt(reference).toString())
        : BY_USERNAME.get(reference.replace(/^@/, "").toLowerCase());
  if (!found) throw new TelegramToolError("NOT_FOUND", "Telegram does not recognize that chat.");
  return found;
}

export type FakeGateway = ClosableGateway & { calls: string[] };

/** A gateway with a small fixed address book and message history. Every call is recorded in `calls`. */
export function fakeGateway(overrides: Partial<ClosableGateway> = {}): FakeGateway {
  const calls: string[] = [];
  const base: ClosableGateway = {
    getMe: async () => {
      calls.push("getMe");
      return { id: ADA.id, first_name: "Ada", bot: false, premium: false };
    },
    listDialogs: async (query) => {
      calls.push(`listDialogs:${query.limit}:${query.folder}:${query.query ?? ""}`);
      return { dialogs: [] };
    },
    listUnread: async () => {
      calls.push("listUnread");
      return { dialogs: [] };
    },
    readMessages: async (query) => {
      calls.push(`readMessages:${query.chat}:${query.limit}:${query.offset_id ?? ""}`);
      const below = query.offset_id ?? Number.POSITIVE_INFINITY;
      const chat_id = lookup(query.chat).id;
      // Like the real gateway, every message says which chat it is in, and carries a
      // digest only when the read asks for one. The real digest is taken from the raw
      // message. This one stands for it: it changes when the fake message does.
      const messages = (MESSAGES.get(chat_id) ?? [])
        .filter((entry) => entry.id < below)
        .sort((a, b) => b.id - a.id)
        .slice(0, query.limit)
        .map((entry) => ({
          ...entry,
          chat_id,
          ...(query.revisions ? { revision: `fake:${JSON.stringify(entry)}` } : {}),
        }));
      return { messages };
    },
    searchMessages: async (query) => {
      calls.push(`searchMessages:${query.chat ?? "global"}:${query.query}`);
      return { messages: [] };
    },
    getChatInfo: async (chat) => {
      calls.push(`getChatInfo:${chat}`);
      return lookup(chat);
    },
    listContacts: async () => {
      calls.push("listContacts");
      return { contacts: [], truncated: false };
    },
    resolveUsername: async (username) => {
      calls.push(`resolveUsername:${username}`);
      const found = lookup(username);
      return { id: found.id, kind: found.kind, title: found.title, username };
    },
    sendMessage: async (input) => {
      calls.push(`sendMessage:${input.chat}:${input.text}:${input.reply_to ?? ""}`);
      return {
        id: 4,
        chat: input.chat,
        text: input.text,
        ...(input.reply_to !== undefined ? { reply_to: input.reply_to } : {}),
      };
    },
    markRead: async (input) => {
      calls.push(`markRead:${input.chat}`);
      return { chat: input.chat, marked: true };
    },
    forwardMessage: async (input) => {
      calls.push(`forwardMessage:${input.from_chat}:${input.to_chat}:${input.message_id}`);
      return { id: 8, ...input };
    },
    getChannelPosts: async (query) => {
      calls.push(`getChannelPosts:${query.channel}`);
      return { messages: [] };
    },
    close: async () => undefined,
  };
  return { ...base, ...overrides, calls };
}
