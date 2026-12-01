// A real MtprotoGateway over a real TelegramClient that is never connected. Only the
// network call is replaced: `respond` answers each request the library would send.
//
// A fake gateway cannot show what the library itself does with a chat reference or
// what its message objects hold, so the tests that depend on either run on this.
//
// It reaches into teleproto internals to do that (invoke, the session, the entity
// cache). If a teleproto upgrade breaks it, repair it here. Do not drop the tests
// that use it: they are the only ones that exercise the library's own chat lookup
// and its own messages.
import { Api, Logger, TelegramClient, utils } from "teleproto";
import { BinaryReader } from "teleproto/extensions";
import { StringSession } from "teleproto/sessions";
import type { ClosableGateway } from "../src/domain.ts";
import { MtprotoGateway } from "../src/mtproto/gateway.ts";
import { MinInterval } from "../src/rate-limit.ts";

export type Loose = Record<string, any>;

/** A real gateway whose client gets its replies from `respond` instead of from Telegram. */
export function offlineGateway(respond: (request: Loose) => unknown): ClosableGateway {
  const logger = new Logger();
  logger.setLevel("none" as Logger["logLevel"]);
  const client = new TelegramClient(new StringSession(""), 12345, "0123456789abcdef0123456789abcdef", {
    connectionRetries: 0,
    baseLogger: logger,
  });

  // What teleproto's own invoke does around the wire call: resolve the chats a
  // request names, then feed the reply to the session and the entity cache.
  (client as Loose).invoke = async (request: Loose) => {
    await request.resolve(client, utils);
    const result = respond(request);
    await (client.session as Loose).processEntities(result);
    (client as Loose)._entityCache.add(result);
    return result;
  };

  const Gateway = MtprotoGateway as unknown as new (...args: unknown[]) => MtprotoGateway;
  const real = new Gateway(client, new MinInterval(0), 0, 200, []);
  return {
    getMe: () => real.getMe(),
    listDialogs: (query) => real.listDialogs(query),
    listUnread: (query) => real.listUnread(query),
    readMessages: (query) => real.readMessages(query),
    searchMessages: (query) => real.searchMessages(query),
    getChatInfo: (chat) => real.getChatInfo(chat),
    listContacts: (query) => real.listContacts(query),
    resolveUsername: (username) => real.resolveUsername(username),
    sendMessage: (input) => real.sendMessage(input),
    markRead: (input) => real.markRead(input),
    forwardMessage: (input) => real.forwardMessage(input),
    getChannelPosts: (query) => real.getChannelPosts(query),
    close: async () => undefined,
  };
}

/**
 * Writes a library object to bytes and reads it back, which gives the object the
 * library would have built from Telegram's reply. An object made with `new` is not
 * quite the same: it marks unset fields differently and has no `flags` number.
 */
export function fromWire<T extends { getBytes(): Buffer }>(value: T): T {
  return new BinaryReader(value.getBytes()).tgReadObject() as T;
}

/** Which chat a request addresses, written the way this server writes chat ids. */
export function addressed(input: unknown): string {
  if (input instanceof Api.InputPeerChannel || input instanceof Api.InputChannel) return `-100${input.channelId.toString()}`;
  if (input instanceof Api.InputPeerChat) return `-${input.chatId.toString()}`;
  if (input instanceof Api.InputPeerUser || input instanceof Api.InputUser) return input.userId.toString();
  return String((input as { className?: string } | undefined)?.className);
}
