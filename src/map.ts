import type { DialogKind, MediaKind, MessagePreview, MessageSummary } from "./domain.js";
import { DIALOG_PREVIEW_CHARS, MESSAGE_PREVIEW_CHARS } from "./constants.js";

export interface PeerRef {
  className?: string;
  userId?: { toString(): string } | string | number;
  chatId?: { toString(): string } | string | number;
  channelId?: { toString(): string } | string | number;
}

export interface RawMediaAttribute {
  className?: string;
  voice?: boolean;
  roundMessage?: boolean;
}

export interface RawMessage {
  className?: string;
  id?: number;
  date?: number;
  message?: string;
  out?: boolean;
  fromId?: PeerRef;
  peerId?: PeerRef;
  replyTo?: { replyToMsgId?: number };
  replyToMsgId?: number;
  views?: number;
  fwdFrom?: unknown;
  media?: {
    className?: string;
    document?: { attributes?: RawMediaAttribute[] };
  };
  action?: { className?: string };
  sender?: { firstName?: string; lastName?: string; username?: string; title?: string };
  /** Formatting, links, and mentions in the text. Read only by `messageRevision`. */
  entities?: unknown;
  /** The buttons under the message. Read only by `messageRevision`. */
  replyMarkup?: unknown;
  /** Whether the caption sits above the attachment. Read only by `messageRevision`. */
  invertMedia?: unknown;
  /** The rich content of a message that has it. Read only by `messageRevision`. */
  richMessage?: unknown;
}

export function idToString(id: { toString(): string } | string | number | undefined): string | undefined {
  if (id === undefined) return undefined;
  const value = String(id);
  if (!value || value === "undefined") return undefined;
  return value;
}

export function peerId(peer: PeerRef | undefined): string | undefined {
  if (!peer?.className) return undefined;
  switch (peer.className) {
    case "PeerUser":
      return idToString(peer.userId);
    case "PeerChat": {
      const id = idToString(peer.chatId);
      return id ? `-${id}` : undefined;
    }
    case "PeerChannel": {
      const id = idToString(peer.channelId);
      return id ? `-100${id}` : undefined;
    }
    default:
      return undefined;
  }
}

export function mediaKind(media: unknown): MediaKind {
  const name = mediaClassName(media);
  if (!name || name === "MessageMediaEmpty") return "none";
  switch (name) {
    case "MessageMediaPhoto":
      return "photo";
    case "MessageMediaDocument":
      return documentKind(documentAttributes(media));
    case "MessageMediaGeo":
    case "MessageMediaGeoLive":
    case "MessageMediaVenue":
    case "MessageMediaContact":
    case "MessageMediaPoll":
    case "MessageMediaDice":
    case "MessageMediaWebPage":
    case "MessageMediaGame":
    case "MessageMediaInvoice":
    case "MessageMediaStory":
    case "MessageMediaGiveaway":
    case "MessageMediaGiveawayResults":
    case "MessageMediaPaidMedia":
    case "MessageMediaToDo":
    case "MessageMediaVideoStream":
      return "other";
    default:
      return "other";
  }
}

function mediaClassName(media: unknown): string | undefined {
  if (typeof media !== "object" || media === null || !("className" in media)) return undefined;
  const name = (media as { className?: unknown }).className;
  return typeof name === "string" ? name : undefined;
}

function documentAttributes(media: unknown): RawMediaAttribute[] | undefined {
  if (typeof media !== "object" || media === null || !("document" in media)) return undefined;
  const document = (media as { document?: unknown }).document;
  if (typeof document !== "object" || document === null || !("attributes" in document)) return undefined;
  const attributes = (document as { attributes?: unknown }).attributes;
  return Array.isArray(attributes) ? (attributes as RawMediaAttribute[]) : undefined;
}

function documentKind(attributes: RawMediaAttribute[] | undefined): MediaKind {
  for (const attribute of attributes ?? []) {
    switch (attribute.className) {
      case "DocumentAttributeSticker":
        return "sticker";
      case "DocumentAttributeAudio":
        return attribute.voice || attribute.roundMessage ? "voice" : "other";
      case "DocumentAttributeVideo":
        return "video";
      default:
        break;
    }
  }
  return "document";
}

export function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

export function unixDate(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
  return new Date(seconds * 1000).toISOString();
}

export function senderLabel(sender: RawMessage["sender"]): string | undefined {
  if (!sender) return undefined;
  const person = [sender.firstName, sender.lastName].filter((part) => part && part.trim()).join(" ");
  return person || sender.title || sender.username;
}

export function summarizeMessage(
  message: RawMessage,
  options?: { maxChars?: number; names?: ReadonlyMap<string, string> },
): MessageSummary | undefined {
  if (message.className === "MessageEmpty" || typeof message.id !== "number") return undefined;
  const maxChars = options?.maxChars ?? MESSAGE_PREVIEW_CHARS;
  const action = message.action?.className ? `[${message.action.className}]` : "";
  const raw = message.message?.length ? message.message : action;
  const clipped = clipText(raw, maxChars);
  const senderId = peerId(message.fromId);
  const summary: MessageSummary = {
    id: message.id,
    text: clipped.text,
    truncated: clipped.truncated,
    outgoing: Boolean(message.out),
    forwarded: message.fwdFrom !== undefined,
    media: mediaKind(message.media),
  };
  const chatId = peerId(message.peerId);
  const date = unixDate(message.date);
  const reply = message.replyTo?.replyToMsgId ?? message.replyToMsgId;
  const senderName = senderLabel(message.sender) ?? (senderId ? options?.names?.get(senderId) : undefined);
  if (chatId) summary.chat_id = chatId;
  if (date) summary.date = date;
  if (senderId) summary.sender_id = senderId;
  if (senderName) summary.sender_name = senderName;
  if (typeof reply === "number") summary.reply_to_message_id = reply;
  if (typeof message.views === "number") summary.views = message.views;
  return summary;
}

export function previewFromMessage(message: RawMessage | undefined): MessagePreview | undefined {
  const summary = message ? summarizeMessage(message, { maxChars: DIALOG_PREVIEW_CHARS }) : undefined;
  if (!summary?.date) return undefined;
  return {
    id: summary.id,
    date: summary.date,
    text: summary.text,
    truncated: summary.truncated,
    outgoing: summary.outgoing,
  };
}

export function dialogKind(flags: { isUser: boolean; isGroup: boolean; isChannel: boolean }): DialogKind {
  if (flags.isUser) return "user";
  if (flags.isGroup) return "group";
  if (flags.isChannel) return "channel";
  return "unknown";
}

export interface NamedPeer {
  className?: string;
  id?: { toString(): string } | string | number;
  title?: string;
  firstName?: string;
  lastName?: string;
  username?: string;
  phone?: string;
  bot?: boolean;
  mutualContact?: boolean;
  verified?: boolean;
  broadcast?: boolean;
  megagroup?: boolean;
  participantsCount?: number;
}

export function indexPeerNames(peers: readonly NamedPeer[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const peer of peers) {
    const id = peerStorageId(peer);
    const label = peerTitle(peer);
    if (id && label) names.set(id, label);
  }
  return names;
}

export function peerStorageId(peer: NamedPeer): string | undefined {
  const id = idToString(peer.id);
  if (!id) return undefined;
  switch (peer.className) {
    case "User":
      return id;
    case "Chat":
    case "ChatForbidden":
      return `-${id}`;
    case "Channel":
    case "ChannelForbidden":
      return `-100${id}`;
    default:
      return undefined;
  }
}

export function peerTitle(peer: NamedPeer): string | undefined {
  if (peer.title?.trim()) return peer.title.trim();
  const person = [peer.firstName, peer.lastName].filter((part) => part && part.trim()).join(" ");
  return person || peer.username;
}
