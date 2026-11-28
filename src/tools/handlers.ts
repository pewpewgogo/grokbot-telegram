import * as z from "zod/v4";
import { DEFAULT_PAGE_SIZE } from "../constants.js";
import type { DialogFolder, ParseMode, TelegramGateway } from "../domain.js";
import { mapUnknownError } from "../errors.js";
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

const SEND_CONFIRMATION =
  "Not sent. Show this exact recipient and text to the user. Call send_message again with dry_run set to false only after they confirm this draft.";

const FORWARD_CONFIRMATION =
  "Not forwarded. Show the source chat, destination chat, and message id to the user. Call forward_message again with dry_run set to false only after they confirm.";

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

export async function sendMessage(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(sendMessageSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  const parseMode: ParseMode = args.parse_mode ?? "plain";
  const draft = {
    chat: args.chat,
    text: args.text,
    parse_mode: parseMode,
    ...(args.reply_to !== undefined ? { reply_to: args.reply_to } : {}),
  };
  if (args.dry_run !== false) {
    return {
      ok: true,
      data: { dry_run: true, sent: false, draft, confirmation: SEND_CONFIRMATION },
    };
  }
  return fromGateway(() =>
    gateway.sendMessage({
      chat: args.chat,
      text: args.text,
      parse_mode: parseMode,
      ...(args.reply_to !== undefined ? { reply_to: args.reply_to } : {}),
    }),
  );
}

export async function markRead(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(markReadSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  return fromGateway(() =>
    gateway.markRead({
      chat: args.chat,
      ...(args.max_id !== undefined ? { max_id: args.max_id } : {}),
    }),
  );
}

export async function forwardMessage(gateway: TelegramGateway, input: unknown): Promise<ToolResult<unknown>> {
  const parsed = parse(forwardMessageSchema, input);
  if (!parsed.ok) return parsed;
  const args = parsed.data;
  const draft = {
    from_chat: args.from_chat,
    to_chat: args.to_chat,
    message_id: args.message_id,
  };
  if (args.dry_run !== false) {
    return {
      ok: true,
      data: { dry_run: true, forwarded: false, draft, confirmation: FORWARD_CONFIRMATION },
    };
  }
  return fromGateway(() => gateway.forwardMessage(draft));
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
