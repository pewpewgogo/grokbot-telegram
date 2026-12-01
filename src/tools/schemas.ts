import * as z from "zod/v4";
import { isChatRef, isUsername } from "../chat-ref.js";
import { MAX_MESSAGE_CHARS, MAX_PAGE_SIZE, MAX_SEARCH_CHARS } from "../constants.js";

export { isChatRef, isUsername };

const chat = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(isChatRef, "Use me, a @username, or a numeric id from list_dialogs.");

const limit = z.number().int().min(1).max(MAX_PAGE_SIZE).optional();
const cursor = z.string().trim().min(1).max(2000).optional();
const folder = z.enum(["all", "main", "archived"]).optional();
/** The id an earlier call returned with its draft. Its presence is what asks for a real send. */
const draftId = z.string().trim().min(1).max(64).optional();

export const emptySchema = z.object({});

export const listDialogsSchema = z.object({
  limit,
  cursor,
  query: z.string().trim().min(1).max(80).optional(),
  folder,
});

export const listUnreadSchema = z.object({
  limit,
  folder,
});

export const readMessagesSchema = z.object({
  chat,
  limit,
  cursor,
  offset_id: z.number().int().positive().optional(),
});

export const searchMessagesSchema = z.object({
  query: z.string().trim().min(1).max(MAX_SEARCH_CHARS),
  chat: chat.optional(),
  limit,
  cursor,
});

export const chatSchema = z.object({ chat });

export const listContactsSchema = z.object({
  query: z.string().trim().min(1).max(80).optional(),
  limit,
});

export const resolveUsernameSchema = z.object({
  username: z.string().trim().min(1).max(33).refine(isUsername, "Usernames are 5 to 32 characters and start with a letter."),
});

export const sendMessageSchema = z.object({
  chat,
  text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
  reply_to: z.number().int().positive().optional(),
  parse_mode: z.enum(["plain", "md", "html"]).optional(),
  draft_id: draftId,
});

export const markReadSchema = z.object({
  chat,
  max_id: z.number().int().positive().optional(),
});

export const forwardMessageSchema = z.object({
  from_chat: chat,
  to_chat: chat,
  message_id: z.number().int().positive(),
  draft_id: draftId,
});

export const channelPostsSchema = z.object({
  channel: chat,
  limit,
  cursor,
  offset_id: z.number().int().positive().optional(),
});
