import * as z from "zod/v4";
import { parseChatRef } from "../chat-ref.js";
import { DEFAULT_PAGE_SIZE, FORWARD_PREVIEW_CHARS } from "../constants.js";
import type { ChatInfo, DialogFolder, ParseMode, TelegramGateway } from "../domain.js";
import { mapUnknownError, TelegramToolError } from "../errors.js";
import { clipText } from "../map.js";
import { failure, type ToolResult } from "../result.js";
import {
  channelPostsSchema,
  chatSchema,
  emptySchema,
  forwardMessageSchema,
  listContactsSchema,
  listDialogsSchema,
  listUnreadSchema,
  markReadSchema,
  readMessagesSchema,
  resolveUsernameSchema,
  searchMessagesSchema,
  sendMessageSchema,
} from "./schemas.js";
import type {
  ForwardDraft,
  ForwardedMessagePreview,
  ResolvedChat,
  SendDraft,
  WriteControls,
} from "./writes.js";

const SEND_CONFIRMATION =
  "Not sent. Show the user this recipient and this exact text. After they say yes to it, call send_message again with the same chat and text plus this draft_id.";

const FORWARD_CONFIRMATION =
  "Not forwarded. Show the user the source chat, the destination chat, and this message. After they say yes, call forward_message again with the same arguments plus this draft_id.";

const WRITES_OFF = "Sending is turned off on this server (TELEGRAM_ENABLE_WRITES is not set).";

const UNKNOWN_DRAFT =
  "That draft_id is unknown, expired, or already used. Nothing was sent. Create a new draft and ask the user again.";

const CHANGED_DRAFT =
  "These arguments differ from the draft the user was shown, so the draft was discarded and nothing was sent. Create a new draft and ask the user again.";

const CHANGED_MESSAGE =
  "The message changed after this draft was made, so the draft was discarded and nothing was forwarded. Create a new draft to see the message as it is now, and ask the user again.";

const NO_REVISION =
  "The message came back without what this server needs to tell whether it changes before it is forwarded. Nothing was forwarded.";

const DECLINED = "The user declined this in the confirmation prompt. Nothing was sent.";

const NO_PROMPT =
  "This server only sends after the person approves a confirmation prompt (TELEGRAM_REQUIRE_HUMAN_CONFIRM), and this app cannot show one. Nothing was sent.";

/**
 * What the person answered to a confirmation prompt, as far as the current request
 * knows. The answer comes from the host app, never from the tool arguments, so the
 * model cannot supply it.
 */
export interface HumanConfirmation {
  /** False when the host app cannot show a prompt. */
  available: boolean;
  /** The answer attached to this request for `key`, or "none" when the person has not been asked. */
  answer(key: string): "none" | "accepted" | "declined";
}

export interface WriteContext {
  writes: WriteControls;
  human: HumanConfirmation;
}

/** Returned in place of a result when the person has to be asked before anything is sent. */
export interface ConfirmationRequest {
  confirm: { key: string; message: string };
}

export type HandlerResult = ToolResult<unknown> | ConfirmationRequest;

export function isConfirmationRequest(result: HandlerResult): result is ConfirmationRequest {
  return "confirm" in result;
}

function invalidInput(error: z.ZodError): ToolResult<never> {
  const issue = error.issues[0];
  const path = issue?.path.join(".") || "input";
  return failure("INVALID_INPUT", `${path}: ${issue?.message ?? "Invalid input"}`);
}

function parse<T>(schema: z.ZodType<T>, input: unknown): ToolResult<T> {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) return invalidInput(parsed.error);
  return { ok: true, data: parsed.data };
}

async function fromGateway<T>(fn: () => Promise<T>): Promise<ToolResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    const mapped = mapUnknownError(err);
    return failure(mapped.code, mapped.message, mapped.retryAfterSeconds);
  }
}

function pageLimit(limit: number | undefined): number {
  return limit ?? DEFAULT_PAGE_SIZE;
}

function folderOf(folder: DialogFolder | undefined): DialogFolder {
  return folder ?? "all";
}

export async function getMe(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(emptySchema, input);
  if (!parsed.ok) return parsed;
  return fromGateway(() => gateway.getMe());
}

export async function listDialogs(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(listDialogsSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(() =>
    gateway.listDialogs({
      limit: pageLimit(args.limit),
      folder: folderOf(args.folder),
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(args.query ? { query: args.query } : {}),
    }),
  );
}

export async function listUnread(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(listUnreadSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(() =>
    gateway.listUnread({
      limit: pageLimit(args.limit),
      folder: folderOf(args.folder),
    }),
  );
}

export async function readMessages(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(readMessagesSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(() =>
    gateway.readMessages({
      chat: args.chat,
      limit: pageLimit(args.limit),
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(args.offset_id !== undefined ? { offset_id: args.offset_id } : {}),
    }),
  );
}

export async function searchMessages(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(searchMessagesSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(() =>
    gateway.searchMessages({
      query: args.query,
      limit: pageLimit(args.limit),
      ...(args.chat ? { chat: args.chat } : {}),
      ...(args.cursor ? { cursor: args.cursor } : {}),
    }),
  );
}

export async function getChatInfo(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(chatSchema, input);
  if (!parsed.ok) return parsed;
  return fromGateway(() => gateway.getChatInfo(parsed.data.chat));
}

export async function listContacts(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(listContactsSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(() =>
    gateway.listContacts({
      limit: pageLimit(args.limit),
      ...(args.query ? { query: args.query } : {}),
    }),
  );
}

export async function resolveUsername(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(resolveUsernameSchema, input);
  if (!parsed.ok) return parsed;
  return fromGateway(() => gateway.resolveUsername(parsed.data.username.replace(/^@/, "")));
}

/**
 * Sends in two calls. Without `draft_id` nothing is sent: the recipient is resolved
 * and checked against the allowlist, and a draft comes back. With `draft_id` the
 * arguments must match that draft, and the message goes to the chat the draft
 * resolved to.
 */
export async function sendMessage(
  gateway: TelegramGateway,
  input: unknown,
  context?: WriteContext,
): Promise<HandlerResult> {
  if (!context) return failure("FORBIDDEN", WRITES_OFF);
  const parsed = parse(sendMessageSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  const { writes } = context;
  const parseMode: ParseMode = args.parse_mode ?? "plain";

  if (args.draft_id === undefined) {
    return fromGateway(async () => {
      const to = resolvedChat(await gateway.getChatInfo(args.chat));
      await writes.assertRecipient(to.id);
      const draft: SendDraft = {
        kind: "send",
        chat: args.chat,
        to,
        text: args.text,
        parse_mode: parseMode,
        ...(args.reply_to !== undefined ? { reply_to: args.reply_to } : {}),
      };
      const created = writes.drafts.create(draft);
      return {
        sent: false,
        draft: {
          draft_id: created.id,
          to,
          text: draft.text,
          parse_mode: draft.parse_mode,
          ...(draft.reply_to !== undefined ? { reply_to: draft.reply_to } : {}),
          expires_in_seconds: created.expiresInSeconds,
        },
        confirmation: SEND_CONFIRMATION,
      };
    });
  }

  const draftId = args.draft_id;
  const draft = writes.drafts.peek(draftId);
  if (!draft || draft.kind !== "send") return failure("INVALID_INPUT", UNKNOWN_DRAFT);
  const unchanged =
    sameChat(args.chat, draft.chat, draft.to) &&
    args.text === draft.text &&
    parseMode === draft.parse_mode &&
    args.reply_to === draft.reply_to;
  if (!unchanged) {
    writes.drafts.discard(draftId);
    return failure("INVALID_INPUT", CHANGED_DRAFT);
  }
  return confirmThenRun(context, draftId, draft.to, describeSend(draft), async () => {
    const sent = await gateway.sendMessage({
      chat: draft.to.id,
      text: draft.text,
      parse_mode: draft.parse_mode,
      ...(draft.reply_to !== undefined ? { reply_to: draft.reply_to } : {}),
    });
    writes.audit({ tool: "send_message", chat_id: draft.to.id, message_id: sent.id });
    return { ...sent, to: draft.to };
  });
}

export async function markRead(
  gateway: TelegramGateway,
  input: unknown,
  context?: WriteContext,
): Promise<HandlerResult> {
  if (!context) return failure("FORBIDDEN", WRITES_OFF);
  const parsed = parse(markReadSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(async () => {
    const result = await gateway.markRead({
      chat: args.chat,
      ...(args.max_id !== undefined ? { max_id: args.max_id } : {}),
    });
    // The gateway reports the chat it acted on, which is the resolved id when it had to look one up.
    context.writes.audit({ tool: "mark_read", chat: result.chat });
    return result;
  });
}

/** Forwards in two calls, the same way `sendMessage` sends. The draft carries a preview of the message. */
export async function forwardMessage(
  gateway: TelegramGateway,
  input: unknown,
  context?: WriteContext,
): Promise<HandlerResult> {
  if (!context) return failure("FORBIDDEN", WRITES_OFF);
  const parsed = parse(forwardMessageSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  const { writes } = context;

  if (args.draft_id === undefined) {
    return fromGateway(async () => {
      const from = resolvedChat(await gateway.getChatInfo(args.from_chat));
      const to = resolvedChat(await gateway.getChatInfo(args.to_chat));
      await writes.assertRecipient(to.id);
      const { preview: message, revision } = await previewMessage(gateway, from.id, args.message_id);
      const draft: ForwardDraft = {
        kind: "forward",
        from_chat: args.from_chat,
        to_chat: args.to_chat,
        from,
        to,
        message,
        revision,
      };
      const created = writes.drafts.create(draft);
      return {
        forwarded: false,
        draft: { draft_id: created.id, from, to, message, expires_in_seconds: created.expiresInSeconds },
        confirmation: FORWARD_CONFIRMATION,
      };
    });
  }

  const draftId = args.draft_id;
  const draft = writes.drafts.peek(draftId);
  if (!draft || draft.kind !== "forward") return failure("INVALID_INPUT", UNKNOWN_DRAFT);
  const unchanged =
    sameChat(args.from_chat, draft.from_chat, draft.from) &&
    sameChat(args.to_chat, draft.to_chat, draft.to) &&
    args.message_id === draft.message.id;
  if (!unchanged) {
    writes.drafts.discard(draftId);
    return failure("INVALID_INPUT", CHANGED_DRAFT);
  }
  // A sender can edit a message after the draft showed it. This runs before the
  // person is asked and again when their answer arrives. Telegram has no request
  // that forwards a message only if it is unchanged, so this read is the last look:
  // a change that lands between it and the forward below is not caught.
  const current = await fromGateway(() => previewMessage(gateway, draft.from.id, draft.message.id));
  if (!current.ok) return current;
  if (current.data.revision !== draft.revision) {
    writes.drafts.discard(draftId);
    return failure("INVALID_INPUT", CHANGED_MESSAGE);
  }
  return confirmThenRun(context, draftId, draft.to, describeForward(draft), async () => {
    const forwarded = await gateway.forwardMessage({
      from_chat: draft.from.id,
      to_chat: draft.to.id,
      message_id: draft.message.id,
    });
    writes.audit({
      tool: "forward_message",
      from_chat_id: draft.from.id,
      chat_id: draft.to.id,
      message_id: forwarded.id,
    });
    return { ...forwarded, from: draft.from, to: draft.to };
  });
}

/**
 * The last steps before a write goes out, in the order that matters. The recipient
 * and the hourly budget are checked first, so the person is not asked about
 * something that cannot be sent. Then the person is asked, when the app can ask.
 * Only after a yes is the draft used up and the budget spent, because this function
 * runs once to ask and again with the answer.
 */
async function confirmThenRun(
  context: WriteContext,
  draftId: string,
  to: ResolvedChat,
  prompt: string,
  run: () => Promise<unknown>,
): Promise<HandlerResult> {
  const { writes, human } = context;
  try {
    await writes.assertRecipient(to.id);
  } catch (err) {
    const mapped = mapUnknownError(err);
    return failure(mapped.code, mapped.message, mapped.retryAfterSeconds);
  }
  const wait = writes.budget.waitSeconds();
  if (wait > 0) {
    return failure(
      "WRITE_LIMIT",
      `This server sends at most ${writes.budget.maxPerHour} messages an hour and that limit is reached. Nothing was sent.`,
      wait,
    );
  }
  const key = `confirm_${draftId}`;
  const answer = human.answer(key);
  // A no is honoured whatever the app said about being able to ask.
  if (answer === "declined") {
    writes.drafts.discard(draftId);
    return failure("DECLINED", DECLINED);
  }
  if (answer === "none") {
    if (human.available) return { confirm: { key, message: prompt } };
    if (writes.requireHumanConfirm) return failure("FORBIDDEN", NO_PROMPT);
  }
  if (!writes.drafts.claim(draftId)) return failure("INVALID_INPUT", UNKNOWN_DRAFT);
  writes.budget.spend();
  return fromGateway(run);
}

function resolvedChat(info: ChatInfo): ResolvedChat {
  return {
    id: info.id,
    title: info.title,
    kind: info.kind,
    ...(info.username ? { username: info.username } : {}),
  };
}

/** True when `given` names the chat a draft was made for: the same reference, or what it resolved to. */
function sameChat(given: string, drafted: string, resolved: ResolvedChat): boolean {
  const key = chatKey(given);
  return (
    key === chatKey(drafted) ||
    key === resolved.id ||
    (resolved.username !== undefined && key === `@${resolved.username.toLowerCase()}`)
  );
}

function chatKey(reference: string): string {
  const ref = parseChatRef(reference);
  switch (ref.kind) {
    case "self":
      return "me";
    case "id":
      return ref.id;
    case "username":
      return `@${ref.username}`;
    default: {
      const unreachable: never = ref;
      return unreachable;
    }
  }
}

/**
 * Fetches the one message a forward names, so the person approving sees what will
 * be forwarded. The preview is a short view of it. `revision` stands for the whole
 * message: the gateway takes it from the message as Telegram returned it, so an
 * edit to a part the preview does not show still changes it.
 */
async function previewMessage(
  gateway: TelegramGateway,
  chatId: string,
  messageId: number,
): Promise<{ preview: ForwardedMessagePreview; revision: string }> {
  // offset_id is exclusive: the newest message below id + 1 is the message itself, when it exists.
  const page = await gateway.readMessages({ chat: chatId, limit: 1, offset_id: messageId + 1, revisions: true });
  const found = page.messages[0];
  if (!found || found.id !== messageId) {
    throw new TelegramToolError("NOT_FOUND", "That message id is not in the chat.");
  }
  // Without it there is nothing to compare a later read with, so nothing is drafted or forwarded.
  if (!found.revision) throw new TelegramToolError("TELEGRAM", NO_REVISION);
  const clipped = clipText(found.text, FORWARD_PREVIEW_CHARS);
  return {
    preview: {
      id: found.id,
      text: clipped.text,
      truncated: found.truncated || clipped.truncated,
      media: found.media,
      ...(found.sender_name ? { sender_name: found.sender_name } : {}),
      ...(found.date ? { date: found.date } : {}),
    },
    revision: found.revision,
  };
}

function chatLabel(chat: ResolvedChat): string {
  return `${chat.title} (${chat.kind}${chat.username ? `, @${chat.username}` : ""}, id ${chat.id})`;
}

function describeSend(draft: SendDraft): string {
  return [
    "Send this Telegram message from your account?",
    "",
    `To: ${chatLabel(draft.to)}`,
    ...(draft.reply_to !== undefined ? [`In reply to message ${draft.reply_to}`] : []),
    ...(draft.parse_mode !== "plain" ? [`Formatting: ${draft.parse_mode}`] : []),
    "",
    draft.text,
  ].join("\n");
}

function describeForward(draft: ForwardDraft): string {
  const { message } = draft;
  const origin = [
    message.sender_name ? `from ${message.sender_name}` : undefined,
    message.date ? `sent ${message.date}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(", ");
  return [
    "Forward this Telegram message from your account?",
    "",
    `From chat: ${chatLabel(draft.from)}`,
    `To: ${chatLabel(draft.to)}`,
    `Message ${message.id}${origin ? ` (${origin})` : ""}:`,
    "",
    message.text || `[${message.media === "none" ? "no text" : message.media}]`,
    ...(message.truncated ? ["[the text continues beyond this preview]"] : []),
  ].join("\n");
}

export async function getChannelPosts(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(channelPostsSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(() =>
    gateway.getChannelPosts({
      channel: args.channel,
      limit: pageLimit(args.limit),
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(args.offset_id !== undefined ? { offset_id: args.offset_id } : {}),
    }),
  );
}
