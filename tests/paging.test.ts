// A paging cursor names a message, and for a global search the chat it is in. The
// server writes it and reads it back. Whoever holds it in between must not be able
// to read it or to write one.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { guardChats } from "../src/chat-guard.ts";
import type { ClosableGateway } from "../src/domain.ts";
import { MtprotoGateway } from "../src/mtproto/gateway.ts";
import { decodeCursor, encodeCursor } from "../src/paging.ts";
import { MinInterval } from "../src/rate-limit.ts";
import { fakeGateway } from "./fake-gateway.ts";

const invalid = (err: unknown): boolean => (err as { code?: string }).code === "INVALID_CURSOR";

/** Everything a holder could read out of a cursor without the key. */
function readable(cursor: string): string {
  return `${cursor}\n${Buffer.from(cursor, "base64url").toString("latin1")}`;
}

describe("paging cursors", () => {
  const fields = { kind: "global-search", offsetId: 70, offsetRate: 1700000170, offsetPeer: "777000" };

  it("come back as they went in", () => {
    assert.deepEqual(decodeCursor(encodeCursor(fields)), fields);
    assert.deepEqual(decodeCursor(encodeCursor({ kind: "dialogs", offsetDate: 1700000000, offsetId: 0 })), {
      kind: "dialogs",
      offsetDate: 1700000000,
      offsetId: 0,
    });
  });

  it("do not show the chat or the message they point at", () => {
    const cursor = encodeCursor(fields);
    for (const part of ["777000", "offsetPeer", "global-search", "1700000170"]) {
      assert.equal(readable(cursor).includes(part), false, part);
    }
    // The same position is a different token each time, so two cursors cannot be compared either.
    assert.notEqual(encodeCursor(fields), cursor);
    // A user id and a channel id differ in length. The cursors that hold them do not.
    assert.equal(encodeCursor({ ...fields, offsetPeer: "-1001234567890" }).length, cursor.length);
    assert.ok(cursor.length <= 2000);
  });

  it("are refused when altered, forged, or not a cursor at all", () => {
    const cursor = encodeCursor(fields);
    const swap = (at: number): string => {
      const index = at < 0 ? cursor.length + at : at;
      return cursor.slice(0, index) + (cursor[index] === "A" ? "B" : "A") + cursor.slice(index + 1);
    };
    const forged = Buffer.from(JSON.stringify(fields), "utf8").toString("base64url");
    // Every character is covered: the nonce, the tag, the body, and the last
    // character, whose spare bits do not reach the decoded bytes.
    for (const bad of [swap(0), swap(20), swap(45), swap(-1), cursor.slice(0, -4), forged, "next", "%%%", "", `${cursor}%`, `${cursor}=`]) {
      assert.throws(() => decodeCursor(bad), invalid, bad);
    }
  });
});

describe("global search over the real gateway", () => {
  const SERVICE = 777000;
  const FRIEND = 4242;
  type SearchRequest = { className?: string; offsetPeer?: unknown; offsetId?: number; offsetRate?: number; limit?: number };

  /** A real gateway over a client that searches three hits, newest first. The middle one is in the service chat. */
  function searching(): { gateway: ClosableGateway; requests: SearchRequest[] } {
    const requests: SearchRequest[] = [];
    const hits = [
      { className: "Message", id: 80, date: 1700000180, message: "the code review", peerId: { className: "PeerUser", userId: FRIEND } },
      { className: "Message", id: 70, date: 1700000170, message: "Login code: 12345", peerId: { className: "PeerUser", userId: SERVICE } },
      { className: "Message", id: 60, date: 1700000160, message: "promo code", peerId: { className: "PeerUser", userId: FRIEND } },
    ];
    const client = {
      invoke: async (request: SearchRequest) => {
        requests.push(request);
        // Like Telegram, it returns what follows the message the request names, up to the limit.
        const from = hits.findIndex((hit) => hit.id === request.offsetId) + 1;
        const messages = hits.slice(from, from + (request.limit ?? 0));
        const last = messages.at(-1);
        return {
          className: "messages.MessagesSlice",
          messages,
          users: [],
          chats: [],
          ...(last ? { nextRate: last.date } : {}),
        };
      },
    };
    const Gateway = MtprotoGateway as unknown as new (...args: unknown[]) => MtprotoGateway;
    const real = new Gateway(client, new MinInterval(0), 0, 200, []);
    return { gateway: { ...fakeGateway(), searchMessages: (query) => real.searchMessages(query) }, requests };
  }

  it("pages past a hit in a listed chat without saying which chat or message it was", async () => {
    const { gateway, requests } = searching();
    const guarded = guardChats(gateway, [String(SERVICE)]);

    // The hidden hit is replaced by the one after it, so the page is full.
    const page = await guarded.searchMessages({ query: "code", limit: 2 });
    assert.deepEqual(page.messages.map((entry) => entry.text), ["the code review", "promo code"]);
    assert.ok(page.next_cursor, "a full page carries a cursor");
    const shown = `${JSON.stringify(page)}\n${readable(page.next_cursor)}`;
    for (const part of [String(SERVICE), "Login code", "offsetPeer"]) {
      assert.equal(shown.includes(part), false, part);
    }

    // The server still reads its own cursor: the request for the missing hit starts after the hidden one.
    const refill = requests[1];
    assert.equal(refill?.className, "messages.SearchGlobal");
    assert.equal(refill?.offsetPeer, SERVICE);
    assert.equal(refill?.offsetId, 70);
    assert.equal(refill?.offsetRate, 1700000170);
    assert.equal(refill?.limit, 1);

    // The cursor the caller holds points after the last hit it was shown.
    await guarded.searchMessages({ query: "code", limit: 2, cursor: page.next_cursor });
    const next = requests[2];
    assert.equal(next?.offsetPeer, FRIEND);
    assert.equal(next?.offsetId, 60);
    assert.equal(next?.offsetRate, 1700000160);
    assert.equal(requests.length, 3);
  });
});
