// The deny list against the real gateway and the client library's own chat lookup.
//
// The library decides which chat a reference names, and it is lenient: the same
// digits can reach a user, a group, or a channel, and a word that is not a username
// can match a chat's title. A fake gateway cannot show that, so these tests run the
// real MtprotoGateway over a real TelegramClient that is never connected. Only the
// network call is replaced.
//
// The harness reaches into teleproto internals to do that (invoke, the session, the
// entity cache). If a teleproto upgrade breaks it, repair the harness. Do not drop
// the tests: they are the only ones that exercise real chat resolution.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import bigInt from "big-integer";
import { Api, Logger, TelegramClient, utils } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { guardChats } from "../src/chat-guard.ts";
import type { ClosableGateway, MessagePage } from "../src/domain.ts";
import { MtprotoGateway } from "../src/mtproto/gateway.ts";
import { MinInterval } from "../src/rate-limit.ts";

type Loose = Record<string, any>;

const CHANNEL = 1234567890; // listed as -1001234567890
const GROUP = 4123456789; // listed as -4123456789
const SERVICE = 777000;
const FRIEND = 4242;

const SECRETS = ["BOARD: acquisition closes friday", "FAMILY: the alarm code is 4411", "Login code: 12345"];

const channel = () =>
  new Api.Channel({
    id: bigInt(CHANNEL),
    accessHash: bigInt(424242),
    title: "Board",
    photo: new Api.ChatPhotoEmpty(),
    date: 1700000000,
    megagroup: true,
  });
const group = () =>
  new Api.Chat({
    id: bigInt(GROUP),
    title: "Family",
    photo: new Api.ChatPhotoEmpty(),
    participantsCount: 3,
    date: 1700000000,
    version: 1,
  });
const service = () => new Api.User({ id: bigInt(SERVICE), accessHash: bigInt(777), firstName: "Telegram" });
const friend = () => new Api.User({ id: bigInt(FRIEND), accessHash: bigInt(99), firstName: "Grace" });

const peer = {
  channel: () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) }),
  group: () => new Api.PeerChat({ chatId: bigInt(GROUP) }),
  service: () => new Api.PeerUser({ userId: bigInt(SERVICE) }),
  friend: () => new Api.PeerUser({ userId: bigInt(FRIEND) }),
};

function message(id: number, where: Api.TypePeer, text: string): Api.Message {
  return new Api.Message({ id, peerId: where, date: 1700000100 + id, message: text });
}

const history = {
  channel: () => message(50, peer.channel(), "BOARD: acquisition closes friday"),
  group: () => message(60, peer.group(), "FAMILY: the alarm code is 4411"),
  service: () => message(70, peer.service(), "Login code: 12345"),
  friend: () => message(80, peer.friend(), "lunch on friday?"),
};

function dialog(where: Api.TypePeer, topMessage: number): Api.Dialog {
  return new Api.Dialog({
    peer: where,
    topMessage,
    readInboxMaxId: 0,
    readOutboxMaxId: 0,
    unreadCount: 1,
    unreadMentionsCount: 0,
    unreadReactionsCount: 0,
    unreadPollVotesCount: 0,
    notifySettings: new Api.PeerNotifySettings({}),
  });
}

/** Which chat a request addresses, written the way this server writes chat ids. */
function addressed(input: unknown): string {
  if (input instanceof Api.InputPeerChannel || input instanceof Api.InputChannel) return `-100${input.channelId.toString()}`;
  if (input instanceof Api.InputPeerChat) return `-${input.chatId.toString()}`;
  if (input instanceof Api.InputPeerUser || input instanceof Api.InputUser) return input.userId.toString();
  return String((input as { className?: string } | undefined)?.className);
}

function messagesOf(chat: string): Api.Message[] {
  switch (chat) {
    case `-100${CHANNEL}`:
      return [history.channel()];
    case `-${GROUP}`:
      return [history.group()];
    case String(SERVICE):
      return [history.service()];
    case String(FRIEND):
      return [history.friend()];
    default:
      return [];
  }
}

/**
 * A real gateway whose client answers from a small fixed account. `wire` lists the
 * requests that would have gone to Telegram, with the chat each one addressed.
 */
function offlineGateway(): { gateway: ClosableGateway; wire: string[] } {
  const logger = new Logger();
  logger.setLevel("none" as Logger["logLevel"]);
  const client = new TelegramClient(new StringSession(""), 12345, "0123456789abcdef0123456789abcdef", {
    connectionRetries: 0,
    baseLogger: logger,
  });
  const wire: string[] = [];
  const everyone = { chats: [channel(), group()], users: [service(), friend()], topics: [] };

  const respond = (request: Loose): unknown => {
    switch (request.className) {
      case "messages.GetDialogs":
        return new Api.messages.Dialogs({
          dialogs: [dialog(peer.channel(), 50), dialog(peer.group(), 60), dialog(peer.service(), 70), dialog(peer.friend(), 80)],
          messages: [history.channel(), history.group(), history.service(), history.friend()],
          ...everyone,
        });
      case "messages.GetHistory": {
        const chat = addressed(request.peer);
        wire.push(`GetHistory:${chat}`);
        return new Api.messages.Messages({ messages: messagesOf(chat), ...everyone });
      }
      case "messages.Search": {
        const chat = addressed(request.peer);
        wire.push(`Search:${chat}`);
        return new Api.messages.Messages({ messages: messagesOf(chat), ...everyone });
      }
      case "messages.SearchGlobal":
        wire.push("SearchGlobal");
        return new Api.messages.Messages({
          messages: [history.channel(), history.group(), history.service(), history.friend()],
          ...everyone,
        });
      case "channels.GetChannels":
        wire.push(`GetChannels:${request.id.map(addressed).join(",")}`);
        if (request.id.some((id: unknown) => addressed(id) !== `-100${CHANNEL}`)) {
          throw Object.assign(new Error("CHANNEL_INVALID"), { errorMessage: "CHANNEL_INVALID" });
        }
        return new Api.messages.Chats({ chats: [channel()] });
      case "messages.GetChats":
        wire.push(`GetChats:${request.id.join(",")}`);
        return new Api.messages.Chats({ chats: [group()] });
      case "users.GetUsers":
        wire.push(`GetUsers:${request.id.map(addressed).join(",")}`);
        return [service(), friend()].filter((user) => request.id.some((id: unknown) => addressed(id) === user.id.toString()));
      case "channels.ReadHistory":
        wire.push(`ReadHistory:${addressed(request.channel)}`);
        return true;
      case "messages.ReadHistory":
        wire.push(`ReadHistory:${addressed(request.peer)}`);
        return new Api.messages.AffectedMessages({ pts: 1, ptsCount: 1 });
      default:
        throw new Error(`unexpected request ${String(request.className)}`);
    }
  };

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
  const gateway: ClosableGateway = {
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
  return { gateway, wire };
}

const DENYLIST = ["777000", `-100${CHANNEL}`, `-${GROUP}`];
const SPELLINGS = [
  // the supergroup
  `-100${CHANNEL}`,
  String(CHANNEL),
  `-${CHANNEL}`,
  `100${CHANNEL}`,
  // the basic group
  `-${GROUP}`,
  String(GROUP),
  `-100${GROUP}`,
  // the service chat
  "777000",
  "000777000",
  "-777000",
  "-100777000",
];

const forbidden = (err: unknown): boolean => (err as { code?: string }).code === "FORBIDDEN";
const texts = (page: MessagePage): string[] => Array.from(page.messages, (entry) => entry.text);
const paging = { limit: 30 };

/** A guarded gateway that has listed its chats once, as any session does first. */
async function warmedUp(denylist: readonly string[] = DENYLIST) {
  const { gateway, wire } = offlineGateway();
  const guarded = guardChats(gateway, denylist);
  const dialogs = await guarded.listDialogs({ ...paging, folder: "all" });
  wire.length = 0;
  return { guarded, wire, dialogs };
}

describe("deny list against the client library's chat lookup", () => {
  it("still reads a chat that is not listed", async () => {
    const { guarded, wire } = await warmedUp();
    assert.deepEqual(texts(await guarded.readMessages({ chat: String(FRIEND), ...paging })), ["lunch on friday?"]);
    assert.deepEqual(wire, [`GetHistory:${FRIEND}`]);
  });

  it("refuses every spelling of a listed id without asking Telegram", async () => {
    const { guarded, wire } = await warmedUp();
    for (const chat of SPELLINGS) {
      await assert.rejects(() => guarded.readMessages({ chat, ...paging }), forbidden, `read_messages ${chat}`);
      await assert.rejects(() => guarded.searchMessages({ chat, query: "code", ...paging }), forbidden, `search_messages ${chat}`);
      await assert.rejects(() => guarded.getChannelPosts({ channel: chat, ...paging }), forbidden, `get_channel_posts ${chat}`);
      await assert.rejects(() => guarded.getChatInfo(chat), forbidden, `get_chat_info ${chat}`);
      await assert.rejects(() => guarded.markRead({ chat }), forbidden, `mark_read ${chat}`);
      await assert.rejects(
        () => guarded.forwardMessage({ from_chat: chat, to_chat: String(FRIEND), message_id: 50 }),
        forbidden,
        `forward_message from ${chat}`,
      );
      await assert.rejects(
        () => guarded.sendMessage({ chat, text: "hi", parse_mode: "plain" }),
        forbidden,
        `send_message ${chat}`,
      );
    }
    assert.deepEqual(wire, []);
  });

  it("refuses a listed chat that is reached through its title", async () => {
    // Neither word is a username. The library falls back to an exact match on the
    // chat's name, which reaches the service chat and the listed group.
    for (const [title, chat] of [
      ["Telegram", String(SERVICE)],
      ["Family", `-${GROUP}`],
    ] as const) {
      const { guarded, wire } = await warmedUp();
      await assert.rejects(() => guarded.readMessages({ chat: title, ...paging }), forbidden, title);
      await assert.rejects(() => guarded.searchMessages({ chat: title, query: "code", ...paging }), forbidden, title);
      // The lookup did reach the listed chat. It was the reply that was refused.
      assert.deepEqual(wire, [`GetHistory:${chat}`, `Search:${chat}`]);
    }
  });

  it("blocks a channel whose entry was written without the -100", async () => {
    const { guarded, dialogs } = await warmedUp(["777000", String(CHANNEL)]);
    const row = dialogs.dialogs.find((entry) => entry.id === `-100${CHANNEL}`);
    assert.equal(row?.restricted, true);
    assert.equal(row?.last_message, undefined);
    await assert.rejects(() => guarded.readMessages({ chat: `-100${CHANNEL}`, ...paging }), forbidden);
  });

  it("keeps listed chats out of the chat list previews and out of global search", async () => {
    const { guarded, dialogs } = await warmedUp();
    const unread = await guarded.listUnread({ ...paging, folder: "all" });
    const found = await guarded.searchMessages({ query: "code", ...paging });
    assert.deepEqual(texts(found), ["lunch on friday?"]);
    const shown = JSON.stringify([dialogs, unread, found]);
    for (const secret of SECRETS) assert.equal(shown.includes(secret), false, secret);
    assert.deepEqual(
      // The library returns its own array type, so copy it into a plain one to compare.
      Array.from(dialogs.dialogs, (entry) => [entry.id, entry.restricted === true]),
      [
        [`-100${CHANNEL}`, true],
        [`-${GROUP}`, true],
        [String(SERVICE), true],
        [String(FRIEND), false],
      ],
    );
  });
});
