import { chatIdKeys, parseChatRef } from "./chat-ref.js";
import { MAX_PAGE_SIZE } from "./constants.js";
import type {
  ClosableGateway,
  DialogPage,
  DialogSummary,
  MessagePage,
  MessageSummary,
  SearchMessagesQuery,
} from "./domain.js";
import { TelegramToolError } from "./errors.js";
import { PeerIdSet, PeerResolver } from "./peers.js";

const DENIED =
  "That chat is on this server's deny list (TELEGRAM_CHAT_DENYLIST). Its messages are not available and it cannot be written to.";

const UNRESOLVED =
  "An entry in TELEGRAM_CHAT_DENYLIST does not match any Telegram chat, so the deny list cannot be applied and no chat is being read. Correct the entry and restart.";

/** The most requests one page of a global search may send to Telegram. */
const GLOBAL_SEARCH_REQUESTS = 6;

interface DenyList {
  /** True for a chat id that names a listed chat, however the id is written. */
  id(id: string): boolean;
  /** True for a reference that can be refused as typed, without a lookup. */
  reference(reference: string): boolean;
}

/**
 * Wraps a gateway so that chats on the deny list cannot be read, searched, written
 * to, or forwarded from. They still appear in the chat list, marked `restricted`
 * and without a message preview. The chats that hold credentials are always on
 * the list: Telegram's service chat (777000), Verification Codes (489000), and
 * BotFather (93372553).
 *
 * A reference is not trusted to say which chat it names. The client library decides
 * that, and it is lenient: the same digits can reach a user, a group, or a channel,
 * and a name that is not a username can match a chat's title. So:
 *
 * - A read is judged by what comes back. Every message carries the id of the chat
 *   it is in, and a page that holds a message from a listed chat is refused.
 * - A write returns nothing to judge, so its chat is settled first and the write
 *   goes to that id.
 * - A numeric reference is compared on its digits alone, which refuses every
 *   spelling of a listed id before any call is made.
 */
export function guardChats(inner: ClosableGateway, denylist: readonly string[]): ClosableGateway {
  const listed = new PeerIdSet(denylist, new PeerResolver(inner));
  const usernames = new Set(
    denylist.map(parseChatRef).flatMap((entry) => (entry.kind === "username" ? [entry.username] : [])),
  );
  let loaded: Promise<DenyList> | undefined;

  // Every guarded call waits for the list. If it cannot be resolved the call fails,
  // so a bad entry never turns into a list that silently denies nothing. A failed
  // lookup is tried again on the next call.
  const denyList = (): Promise<DenyList> => {
    loaded ??= listed
      .get()
      .then((ids): DenyList => {
        const keys = new Set([...ids].flatMap(chatIdKeys));
        const id = (value: string): boolean =>
          // An id that is not a number cannot be compared, so it is treated as listed.
          !/^-?\d+$/.test(value) || chatIdKeys(value).some((key) => keys.has(key));
        return {
          id,
          reference: (reference) => {
            const ref = parseChatRef(reference);
            if (ref.kind === "id") return id(ref.id);
            return ref.kind === "username" && usernames.has(ref.username);
          },
        };
      })
      .catch((err: unknown) => {
        loaded = undefined;
        if (err instanceof TelegramToolError && err.code !== "NOT_FOUND") throw err;
        throw new TelegramToolError("CONFIG", UNRESOLVED, { cause: err });
      });
    return loaded;
  };

  const refuse = (): never => {
    throw new TelegramToolError("FORBIDDEN", DENIED);
  };

  /**
   * Checks one chat's messages on the way out. A message that names no chat cannot
   * be checked, so it is left out.
   */
  const fromOneChat = (page: MessagePage, denied: DenyList): MessagePage => {
    const messages = page.messages.filter((message) => message.chat_id !== undefined);
    if (messages.some((message) => denied.id(message.chat_id as string))) refuse();
    return { ...page, messages };
  };

  /**
   * Searches every chat and leaves out the hits from listed ones.
   *
   * Leaving a hit out must not show. A page that came back short and still carried
   * a cursor would say that something was dropped, so the hits that are left out are
   * replaced by later ones until the page is full or the results end. The caller
   * then sees what it would see if the listed chats had no hits: a full page with a
   * cursor, or a short page with none.
   *
   * A page can only end where a response from Telegram ends, because that is the
   * only place a cursor can point to. So the first request is the caller's own, and
   * the second asks for exactly what is missing. After that the search asks for the
   * largest response Telegram gives, to get past a run of hidden hits, and when one
   * holds more than fits it asks again for just the stretch that ends on the last
   * hit kept.
   *
   * The requests for one page are capped. At the cap the page is returned as it is,
   * with no cursor, like a search whose results ended. The last request allowed is
   * again for exactly what is missing, so it cannot hold more than fits.
   */
  const searchAllChats = async (query: SearchMessagesQuery, denied: DenyList): Promise<MessagePage> => {
    const shown = (message: MessageSummary): boolean => message.chat_id !== undefined && !denied.id(message.chat_id);
    const found: MessageSummary[] = [];
    let cursor = query.cursor;
    let size = query.limit;
    for (let request = 1; request <= GLOBAL_SEARCH_REQUESTS; request += 1) {
      const missing = query.limit - found.length;
      const page = await inner.searchMessages({ query: query.query, limit: size, ...(cursor ? { cursor } : {}) });
      const kept = page.messages.filter(shown);
      if (kept.length >= missing) {
        const stretch = page.messages.indexOf(kept[missing - 1] as MessageSummary) + 1;
        if (stretch < size) {
          size = stretch;
          continue;
        }
        return {
          messages: [...found, ...kept.slice(0, missing)],
          ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}),
        };
      }
      found.push(...kept);
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
      const exact = request === 1 || request + 1 === GLOBAL_SEARCH_REQUESTS;
      size = exact ? query.limit - found.length : MAX_PAGE_SIZE;
    }
    return { messages: found };
  };

  /** Settles which chat a write goes to, and refuses a listed one. */
  const writeTarget = async (reference: string, denied: DenyList): Promise<string> => {
    if (denied.reference(reference)) refuse();
    if (parseChatRef(reference).kind === "id") return reference;
    const info = await inner.getChatInfo(reference);
    if (denied.id(info.id)) refuse();
    return info.id;
  };

  const withoutPreviews = async (load: () => Promise<DialogPage>): Promise<DialogPage> => {
    const denied = await denyList();
    const page = await load();
    return { ...page, dialogs: page.dialogs.map((dialog) => (denied.id(dialog.id) ? restricted(dialog) : dialog)) };
  };

  return {
    getMe: () => inner.getMe(),
    listContacts: (query) => inner.listContacts(query),
    resolveUsername: (username) => inner.resolveUsername(username),
    close: () => inner.close(),

    listDialogs: (query) => withoutPreviews(() => inner.listDialogs(query)),
    listUnread: (query) => withoutPreviews(() => inner.listUnread(query)),

    readMessages: async (query) => {
      const denied = await denyList();
      if (denied.reference(query.chat)) refuse();
      return fromOneChat(await inner.readMessages(query), denied);
    },
    getChannelPosts: async (query) => {
      const denied = await denyList();
      if (denied.reference(query.channel)) refuse();
      return fromOneChat(await inner.getChannelPosts(query), denied);
    },
    searchMessages: async (query) => {
      const denied = await denyList();
      if (query.chat) {
        if (denied.reference(query.chat)) refuse();
        return fromOneChat(await inner.searchMessages(query), denied);
      }
      return searchAllChats(query, denied);
    },
    getChatInfo: async (chat) => {
      const denied = await denyList();
      if (denied.reference(chat)) refuse();
      const info = await inner.getChatInfo(chat);
      if (denied.id(info.id)) refuse();
      return info;
    },

    sendMessage: async (input) => {
      const denied = await denyList();
      return inner.sendMessage({ ...input, chat: await writeTarget(input.chat, denied) });
    },
    markRead: async (input) => {
      const denied = await denyList();
      return inner.markRead({ ...input, chat: await writeTarget(input.chat, denied) });
    },
    forwardMessage: async (input) => {
      const denied = await denyList();
      const from_chat = await writeTarget(input.from_chat, denied);
      const to_chat = await writeTarget(input.to_chat, denied);
      return inner.forwardMessage({ ...input, from_chat, to_chat });
    },
  };
}

function restricted(dialog: DialogSummary): DialogSummary {
  const copy: DialogSummary = { ...dialog, restricted: true };
  delete copy.last_message;
  return copy;
}
