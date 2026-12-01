export type DialogKind = "user" | "group" | "channel" | "unknown";
export type ChatKind = "user" | "group" | "channel" | "supergroup";
export type MediaKind = "none" | "photo" | "video" | "document" | "voice" | "sticker" | "other";
export type ParseMode = "plain" | "md" | "html";
export type DialogFolder = "all" | "main" | "archived";

export interface MessagePreview {
  id: number;
  date: string;
  text: string;
  truncated: boolean;
  outgoing: boolean;
}

export interface DialogSummary {
  id: string;
  title: string;
  kind: DialogKind;
  unread_count: number;
  unread_mentions: number;
  pinned: boolean;
  archived: boolean;
  username?: string;
  last_message?: MessagePreview;
  /** Set when the chat is on the server's deny list. Its preview is withheld and it cannot be read. */
  restricted?: boolean;
}

export interface DialogPage {
  dialogs: DialogSummary[];
  next_cursor?: string;
  scanned?: number;
  truncated?: boolean;
}

export interface MessageSummary {
  id: number;
  chat_id?: string;
  date?: string;
  text: string;
  truncated: boolean;
  outgoing: boolean;
  sender_id?: string;
  sender_name?: string;
  reply_to_message_id?: number;
  views?: number;
  forwarded: boolean;
  media: MediaKind;
  /**
   * A digest of everything in the message that its sender can change by editing it.
   * Present only when the read asked for it (`ReadMessagesQuery.revisions`), which
   * no tool does, so it never appears in a tool result. The forward check uses it to
   * tell whether a message is still the one a draft showed.
   */
  revision?: string;
}

export interface MessagePage {
  messages: MessageSummary[];
  next_cursor?: string;
}

export interface AccountProfile {
  id: string;
  first_name?: string;
  last_name?: string;
  username?: string;
  bot: boolean;
  premium: boolean;
}

export interface ChatInfo {
  id: string;
  kind: ChatKind;
  title: string;
  username?: string;
  bot?: boolean;
  verified?: boolean;
  participants_count?: number;
  broadcast?: boolean;
}

export interface ContactSummary {
  id: string;
  first_name?: string;
  last_name?: string;
  username?: string;
  phone?: string;
  bot: boolean;
  mutual: boolean;
}

export interface ContactPage {
  contacts: ContactSummary[];
  truncated: boolean;
}

export interface ResolvedPeer {
  id: string;
  kind: ChatKind;
  title: string;
  username?: string;
}

export interface SendMessageInput {
  chat: string;
  text: string;
  reply_to?: number;
  parse_mode: ParseMode;
}

export interface SentMessage {
  id: number;
  chat: string;
  text: string;
  reply_to?: number;
}

export interface MarkReadInput {
  chat: string;
  max_id?: number;
}

export interface MarkReadResult {
  chat: string;
  marked: true;
  max_id?: number;
}

export interface ForwardInput {
  from_chat: string;
  to_chat: string;
  message_id: number;
}

export interface ForwardedMessage {
  id: number;
  from_chat: string;
  to_chat: string;
  message_id: number;
}

export interface ListDialogsQuery {
  limit: number;
  cursor?: string;
  query?: string;
  folder: DialogFolder;
}

export interface ListUnreadQuery {
  limit: number;
  folder: DialogFolder;
}

export interface ReadMessagesQuery {
  chat: string;
  limit: number;
  cursor?: string;
  offset_id?: number;
  /** Also return each message's `revision`. Set by the forward check, never from tool arguments. */
  revisions?: boolean;
}

export interface SearchMessagesQuery {
  query: string;
  chat?: string;
  limit: number;
  cursor?: string;
}

export interface ListContactsQuery {
  query?: string;
  limit: number;
}

export interface ChannelPostsQuery {
  channel: string;
  limit: number;
  cursor?: string;
  offset_id?: number;
}

export interface TelegramGateway {
  getMe(): Promise<AccountProfile>;
  listDialogs(query: ListDialogsQuery): Promise<DialogPage>;
  listUnread(query: ListUnreadQuery): Promise<DialogPage>;
  readMessages(query: ReadMessagesQuery): Promise<MessagePage>;
  searchMessages(query: SearchMessagesQuery): Promise<MessagePage>;
  getChatInfo(chat: string): Promise<ChatInfo>;
  listContacts(query: ListContactsQuery): Promise<ContactPage>;
  resolveUsername(username: string): Promise<ResolvedPeer>;
  sendMessage(input: SendMessageInput): Promise<SentMessage>;
  markRead(input: MarkReadInput): Promise<MarkReadResult>;
  forwardMessage(input: ForwardInput): Promise<ForwardedMessage>;
  getChannelPosts(query: ChannelPostsQuery): Promise<MessagePage>;
}

export interface ClosableGateway extends TelegramGateway {
  close(): Promise<void>;
}
