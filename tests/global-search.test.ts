// A global search spans every chat, so hits from chats on the deny list are taken
// out of its results. What is left must not show that anything was taken out: a
// search has to look the same whether or not a blocked chat had a hit.
//
// These tests run the real gateway and the deny list against a stand-in for
// Telegram's global search. The stand-in pages the way Telegram documents it and
// refuses a request that continues from anywhere else, so the requests the server
// sends are checked as well as the pages it returns. Nothing here contacts Telegram.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import bigInt from "big-integer";
import { Api } from "teleproto";
import { guardChats } from "../src/chat-guard.ts";
import type { ClosableGateway } from "../src/domain.ts";
import { addressed, fromWire, offlineGateway, type Loose } from "./offline-gateway.ts";

const BLOCKED = 777000;
const FRIEND = 4242;

/**
 * How the stand-in says that more results follow. Telegram's documentation describes
 * the first: an incomplete list comes with a rate to continue from, a complete one
 * with none. It also allows the next two, and paging has to work with each. The
 * last sends a rate of zero with every response. Zero is where a search starts, so
 * it is not a place to continue from, and the search continues as if none was sent.
 */
const RATES = ["when more follows", "with every full response", "never", "of zero"] as const;
type Rates = (typeof RATES)[number];

/**
 * Search results from a layout, newest first. Each letter is one hit: `V` is in a
 * friend's chat and `X` is in the blocked chat. A hit keeps its id when the hits
 * around it are taken away, so a layout can be compared with its visible hits alone.
 */
function results(layout: string): Api.Message[] {
  return Array.from(layout, (letter, index) => {
    const id = 900 - index;
    return new Api.Message({
      id,
      peerId: new Api.PeerUser({ userId: bigInt(letter === "X" ? BLOCKED : FRIEND) }),
      date: 1700000000 + id,
      message: letter === "X" ? `Login code: ${id}` : `the code review ${id}`,
    });
  });
}

const chatOf = (message: Api.Message): string => (message.peerId as Api.PeerUser).userId.toString();
const isVisible = (message: Api.Message): boolean => chatOf(message) === String(FRIEND);

type Asked = { limit: number; after: number | undefined };

/**
 * The real gateway behind the deny list, over a client that answers a global search
 * from `load`ed results. `asked` lists the requests that would have gone to Telegram.
 */
function searchable(): { search: ClosableGateway; load(found: Api.Message[], rates?: Rates): void; asked: Asked[] } {
  let found: Api.Message[] = [];
  let rates: Rates = "when more follows";
  const asked: Asked[] = [];
  /** The rate that went out with the response that ended on a message. */
  const rateSent = new Map<Api.Message, number>();
  const users = [
    new Api.User({ id: bigInt(BLOCKED), accessHash: bigInt(777), firstName: "Telegram" }),
    new Api.User({ id: bigInt(FRIEND), accessHash: bigInt(99), firstName: "Grace" }),
  ];

  const respond = (request: Loose): unknown => {
    if (request.className !== "messages.SearchGlobal") throw new Error(`unexpected request ${String(request.className)}`);
    if (request.q !== "code") throw new Error(`the search was for ${JSON.stringify(request.q)}, not for the caller's word`);
    let from = 0;
    if (request.offsetPeer.className !== "InputPeerEmpty") {
      const at = found.findIndex((entry) => entry.id === request.offsetId && chatOf(entry) === addressed(request.offsetPeer));
      const last = found[at];
      if (!last) throw new Error("the search was continued from a message that is not in the results");
      // Telegram's rule: the rate it sent with that response, or the date of the
      // last message when it sent none.
      const rate = rateSent.get(last) ?? last.date;
      if (request.offsetRate !== rate) {
        throw new Error(`the search was continued with rate ${String(request.offsetRate)}, not ${rate}`);
      }
      from = at + 1;
    }
    asked.push({ limit: request.limit, after: found[from - 1]?.id });

    const messages = found.slice(from, from + request.limit);
    const last = messages.at(-1);
    const more = from + messages.length < found.length;
    const full = messages.length === request.limit;
    /** The rate that goes out with this response, if one does. */
    let rate: number | undefined;
    if (last && rates === "of zero") rate = 0;
    else if (last && (rates === "when more follows" ? more : rates === "with every full response" && full)) rate = last.date + 7;
    if (last && rate) rateSent.set(last, rate);
    else if (last) rateSent.delete(last);

    const rest = { messages, chats: [], users, topics: [] };
    // Read back from bytes, as a reply from Telegram is. A list that was sent
    // without a rate then holds null for it, which an object made here would not.
    if (!more && rate === undefined) return fromWire(new Api.messages.Messages(rest));
    return fromWire(
      new Api.messages.MessagesSlice({
        count: found.length,
        ...(rate === undefined ? {} : { nextRate: rate }),
        ...rest,
      }),
    );
  };

  return {
    search: guardChats(offlineGateway(respond), [String(BLOCKED)]),
    load: (next, how = "when more follows") => {
      found = next;
      rates = how;
      rateSent.clear();
      asked.length = 0;
    },
    asked,
  };
}

type Page = { ids: number[]; more: boolean };

/** Every page of a search, following the cursors a caller is given. */
async function pages(search: ClosableGateway, limit: number): Promise<Page[]> {
  const seen: Page[] = [];
  let cursor: string | undefined;
  do {
    const page = await search.searchMessages({ query: "code", limit, ...(cursor ? { cursor } : {}) });
    seen.push({ ids: page.messages.map((entry) => entry.id), more: page.next_cursor !== undefined });
    cursor = page.next_cursor;
  } while (cursor && seen.length < 50);
  return seen;
}

/** What a search over the visible hits alone shows: full pages that each carry a cursor, then what is left. */
function pagesOfVisible(layout: string, limit: number): Page[] {
  const ids = results(layout).filter(isVisible).map((entry) => entry.id);
  const seen: Page[] = [];
  for (let at = 0; ; at += limit) {
    const page = ids.slice(at, at + limit);
    seen.push({ ids: page, more: page.length === limit });
    if (page.length < limit) return seen;
  }
}

/** Every layout of up to `longest` hits. */
function layouts(longest: number): string[] {
  const all = [""];
  for (const layout of all) {
    if (layout.length < longest) all.push(`${layout}V`, `${layout}X`);
  }
  return all;
}

describe("global search with hits in a blocked chat", () => {
  for (const rates of RATES) {
    // Six hits and pages of one to three cover hidden hits first, last, between
    // visible ones, alone, in a row, and across the end of a page.
    it(`shows the same pages as the visible hits alone, with a rate ${rates}`, async () => {
      const telegram = searchable();
      for (const layout of layouts(6)) {
        for (const limit of [1, 2, 3]) {
          const where = `${layout || "no hits"}, ${limit} to a page`;
          telegram.load(results(layout), rates);
          const withHidden = await pages(telegram.search, limit);
          telegram.load(results(layout).filter(isVisible), rates);
          const visibleOnly = await pages(telegram.search, limit);

          assert.deepEqual(withHidden, visibleOnly, `${where}: the hidden hits changed what the search shows`);
          assert.deepEqual(visibleOnly, pagesOfVisible(layout, limit), `${where}: a page is full with a cursor, or the results ended`);
        }
      }
    });
  }

  it("says the same for a word only the blocked chat has as for a word nothing has", async () => {
    const telegram = searchable();
    telegram.load(results("X"));
    const hidden = await telegram.search.searchMessages({ query: "code", limit: 1 });
    telegram.load(results(""));
    const nothing = await telegram.search.searchMessages({ query: "code", limit: 1 });
    assert.deepEqual(hidden, { messages: [] });
    assert.deepEqual(nothing, { messages: [] });
  });

  it("never returns a hit from the blocked chat", async () => {
    const telegram = searchable();
    telegram.load(results("XVXXVVX"));
    const shown: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await telegram.search.searchMessages({ query: "code", limit: 2, ...(cursor ? { cursor } : {}) });
      shown.push(page);
      cursor = page.next_cursor;
    } while (cursor && shown.length < 50);
    const text = JSON.stringify(shown);
    assert.equal(text.includes("Login code"), false);
    assert.equal(text.includes(String(BLOCKED)), false);
    assert.equal((text.match(/the code review/g) ?? []).length, 3);
  });

  it("sends Telegram one request a page, of the caller's size, when nothing is hidden", async () => {
    const telegram = searchable();
    telegram.load(results("VVVVV"));
    assert.deepEqual(await pages(telegram.search, 2), [
      { ids: [900, 899], more: true },
      { ids: [898, 897], more: true },
      { ids: [896], more: false },
    ]);
    assert.deepEqual(telegram.asked, [
      { limit: 2, after: undefined },
      { limit: 2, after: 899 },
      { limit: 2, after: 897 },
    ]);
  });

  it("asks for what is missing first, then for more at a time, and ends the page on a hit it kept", async () => {
    const telegram = searchable();
    // One visible hit, eight hidden ones, then more visible hits than the page has room for.
    telegram.load(results(`V${"X".repeat(8)}${"V".repeat(8)}`));
    const page = await telegram.search.searchMessages({ query: "code", limit: 3 });
    assert.deepEqual(page.messages.map((entry) => entry.id), [900, 891, 890]);
    assert.ok(page.next_cursor);
    assert.deepEqual(telegram.asked, [
      { limit: 3, after: undefined },
      // Exactly the two that are missing.
      { limit: 2, after: 898 },
      // Still nothing kept, so a full response's worth. It holds more visible hits than fit.
      { limit: 100, after: 896 },
      // The same stretch again, cut to end on the last hit that fits.
      { limit: 6, after: 896 },
    ]);

    // The next page starts right after that hit.
    telegram.asked.length = 0;
    const next = await telegram.search.searchMessages({ query: "code", limit: 3, cursor: page.next_cursor });
    assert.deepEqual(next.messages.map((entry) => entry.id), [889, 888, 887]);
    assert.deepEqual(telegram.asked, [{ limit: 3, after: 890 }]);
  });

  it("gives a full page a cursor when the results end inside a wider response", async () => {
    const telegram = searchable();
    // One visible hit, eight hidden ones, then exactly the two that are missing, and nothing after.
    telegram.load(results(`V${"X".repeat(8)}VV`));
    const page = await telegram.search.searchMessages({ query: "code", limit: 3 });
    assert.deepEqual(page.messages.map((entry) => entry.id), [900, 891, 890]);
    assert.ok(page.next_cursor, "a full page carries a cursor whether or not anything follows");
    assert.deepEqual(telegram.asked.map((request) => request.limit), [3, 2, 100, 6]);

    assert.deepEqual(await telegram.search.searchMessages({ query: "code", limit: 3, cursor: page.next_cursor }), {
      messages: [],
    });
  });

  it("fills a page that has 300 hidden hits before its last hit", async () => {
    const telegram = searchable();
    // They do not have to be in a row: 150, a visible hit, 150 more, and the two that fill the page.
    telegram.load(results(`${"X".repeat(150)}V${"X".repeat(150)}VV`));
    const page = await telegram.search.searchMessages({ query: "code", limit: 3 });
    assert.deepEqual(page.messages.map((entry) => entry.id), [750, 599, 598]);
    assert.ok(page.next_cursor);
    // The last request is the stretch of the fifth one that ends on the last hit kept.
    assert.deepEqual(telegram.asked.map((request) => request.limit), [3, 3, 100, 100, 100, 97]);
  });

  it("stops after a long run of hidden hits, and says no more than that the results ended", async () => {
    const telegram = searchable();
    // One visible hit, 400 hidden ones, then two more visible hits.
    const layout = `V${"X".repeat(400)}VV`;
    telegram.load(results(layout));
    const page = await telegram.search.searchMessages({ query: "code", limit: 2 });
    // A short page with no cursor, which is also what a search with one hit returns.
    assert.deepEqual(page.messages.map((entry) => entry.id), [900]);
    assert.equal(page.next_cursor, undefined);
    // Six requests: the caller's, what was missing, three wide ones, and what was missing again.
    assert.deepEqual(telegram.asked.map((request) => request.limit), [2, 1, 100, 100, 100, 1]);

    // This is where the check stops holding. A larger page looks further, so it
    // does reach the hits behind the run, and the two answers differ.
    telegram.load(results(layout));
    const larger = await telegram.search.searchMessages({ query: "code", limit: 100 });
    assert.deepEqual(larger.messages.map((entry) => entry.id), [900, 499, 498]);
    assert.equal(larger.next_cursor, undefined);
  });
});
