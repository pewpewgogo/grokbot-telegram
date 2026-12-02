import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { VERSION } from "../src/constants.ts";
import { mapUnknownError } from "../src/errors.ts";
import { dialogKind, mediaKind, peerId, summarizeMessage } from "../src/map.ts";
import { decodeCursor, encodeCursor } from "../src/paging.ts";
import { MinInterval, withFloodRetry } from "../src/rate-limit.ts";
import { redactLog, redactSecrets } from "../src/redact.ts";
import { failure, toCallToolResult } from "../src/result.ts";

const session = "1".repeat(80);
const hash = "a".repeat(32);
const token = "t".repeat(32);

describe("config", () => {
  it("reads secrets without echoing them", () => {
    const config = loadConfig({
      TELEGRAM_API_ID: "12345",
      TELEGRAM_API_HASH: hash,
      TELEGRAM_STRING_SESSION: session,
      TELEGRAM_MCP_TRANSPORT: "http",
      TELEGRAM_MCP_HOST: "127.0.0.1",
      TELEGRAM_MCP_PORT: "8787",
      TELEGRAM_MCP_AUTH_TOKEN: token,
    });
    assert.equal(config.apiId, 12345);
    assert.equal(config.transport, "http");
    assert.equal(config.mtproto, "tcp");
    assert.equal(config.port, 8787);
    assert.ok(config.secrets.includes(hash));
    assert.ok(config.secrets.includes(session));
    assert.ok(config.secrets.includes(token));
  });

  it("requires a long token for http on every bind, loopback included", () => {
    const http = {
      TELEGRAM_API_ID: "123",
      TELEGRAM_API_HASH: hash,
      TELEGRAM_STRING_SESSION: session,
      TELEGRAM_MCP_TRANSPORT: "http",
    };
    assert.throws(() => loadConfig(http), /requires TELEGRAM_MCP_AUTH_TOKEN/);
    assert.throws(() => loadConfig({ ...http, TELEGRAM_MCP_HOST: "127.0.0.1" }), /requires TELEGRAM_MCP_AUTH_TOKEN/);
    assert.throws(
      () => loadConfig({ ...http, TELEGRAM_MCP_AUTH_TOKEN: "${TELEGRAM_MCP_AUTH_TOKEN}" }),
      /requires TELEGRAM_MCP_AUTH_TOKEN/,
    );
    assert.throws(
      () => loadConfig({ ...http, TELEGRAM_MCP_AUTH_TOKEN: "short-token" }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /at least 32 characters/);
        assert.doesNotMatch(message, /short-token/);
        return true;
      },
    );
    assert.equal(loadConfig({ ...http, TELEGRAM_MCP_AUTH_TOKEN: token }).authToken, token);

    // stdio never listens, so it needs no token.
    const stdio = loadConfig({ TELEGRAM_API_ID: "123", TELEGRAM_API_HASH: hash, TELEGRAM_STRING_SESSION: session });
    assert.equal(stdio.transport, "stdio");
    assert.equal(stdio.authToken, undefined);
  });

  it("reads optional plugin fields that the host left unfilled as unset", () => {
    const config = loadConfig({
      TELEGRAM_API_ID: "123",
      TELEGRAM_API_HASH: hash,
      TELEGRAM_STRING_SESSION: session,
      TELEGRAM_TRANSPORT: "${TELEGRAM_TRANSPORT}",
      TELEGRAM_ENABLE_WRITES: "${TELEGRAM_ENABLE_WRITES}",
      TELEGRAM_SEND_ALLOWLIST: "${TELEGRAM_SEND_ALLOWLIST}",
      TELEGRAM_MAX_SENDS_PER_HOUR: "${TELEGRAM_MAX_SENDS_PER_HOUR}",
      TELEGRAM_REQUIRE_HUMAN_CONFIRM: "${TELEGRAM_REQUIRE_HUMAN_CONFIRM}",
      TELEGRAM_CHAT_DENYLIST: "${TELEGRAM_CHAT_DENYLIST}",
    });
    assert.equal(config.mtproto, "tcp");
    assert.equal(config.writes, undefined);
    assert.deepEqual(config.chatDenylist, ["777000", "489000", "93372553"]);
  });

  it("refuses a public bind without a token and does not include the bad value", () => {
    assert.throws(
      () =>
        loadConfig({
          TELEGRAM_API_ID: "nope",
          TELEGRAM_API_HASH: hash,
          TELEGRAM_STRING_SESSION: session,
        }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, "CONFIG");
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /numeric api_id/);
        assert.doesNotMatch(message, /nope/);
        return true;
      },
    );

    assert.throws(
      () =>
        loadConfig({
          TELEGRAM_API_ID: "123",
          TELEGRAM_API_HASH: hash,
          TELEGRAM_STRING_SESSION: session,
          TELEGRAM_MCP_TRANSPORT: "http",
          TELEGRAM_MCP_HOST: "0.0.0.0",
        }),
      /TELEGRAM_MCP_AUTH_TOKEN/,
    );

    assert.throws(
      () =>
        loadConfig({
          TELEGRAM_API_ID: "123",
          TELEGRAM_API_HASH: hash,
          TELEGRAM_STRING_SESSION: session,
          TELEGRAM_TRANSPORT: "not-a-transport",
        }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /TELEGRAM_TRANSPORT must be tcp or websocket/);
        assert.doesNotMatch(message, /not-a-transport/);
        return true;
      },
    );
  });
});

describe("version", () => {
  it("is the same in the source, the package files, and both plugin manifests", () => {
    const read = (file: string) =>
      JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")) as {
        version?: string;
        packages?: Record<string, { version?: string }>;
      };
    // bin/start.mjs compares the built VERSION with package.json to spot a stale
    // build, so a mismatch would make every launch rebuild.
    assert.equal(read("package.json").version, VERSION);
    assert.equal(read("package-lock.json").version, VERSION);
    assert.equal(read("package-lock.json").packages?.[""]?.version, VERSION);
    assert.equal(read(".cursor-plugin/plugin.json").version, VERSION);
    assert.equal(read(".grok-plugin/plugin.json").version, VERSION);
  });
});

describe("errors and redaction", () => {
  it("maps flood waits and auth failures", () => {
    const flood = mapUnknownError({ name: "FloodWaitError", errorMessage: "FLOOD_WAIT_9", seconds: 9 });
    assert.equal(flood.code, "FLOOD_WAIT");
    assert.equal(flood.retryAfterSeconds, 9);

    const revoked = mapUnknownError({ errorMessage: "SESSION_REVOKED" });
    assert.equal(revoked.code, "AUTH");
    assert.match(revoked.message, /StringSession/);

    const forbidden = mapUnknownError({ errorMessage: "CHAT_WRITE_FORBIDDEN" });
    assert.equal(forbidden.code, "FORBIDDEN");
  });

  it("removes session material from logs and tool errors", () => {
    const leaked = `failed with ${session} and ${hash}`;
    assert.equal(redactSecrets(leaked, [session, hash]).includes(session), false);
    assert.equal(redactSecrets(leaked, [session, hash]).includes(hash), false);
    assert.match(redactLog(`token ${"B".repeat(120)}`, []), /\[redacted\]/);
  });

  it("marks tool failures", () => {
    const result = toCallToolResult(failure("FLOOD_WAIT", "wait", 4));
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /retry_after_seconds/);
  });
});

describe("paging, mapping, and rate limits", () => {
  it("round-trips cursors", () => {
    const cursor = encodeCursor({ kind: "global-search", offsetId: 10, offsetRate: 20, offsetPeer: "-1005" });
    assert.deepEqual(decodeCursor(cursor), {
      kind: "global-search",
      offsetId: 10,
      offsetRate: 20,
      offsetPeer: "-1005",
    });
    assert.throws(() => decodeCursor("%%%"), /not valid/);
  });

  it("summarizes messages and dialog kinds", () => {
    const summary = summarizeMessage({
      className: "Message",
      id: 4,
      date: 1_700_000_000,
      message: "x".repeat(20),
      out: true,
      fromId: { className: "PeerUser", userId: "42" },
      peerId: { className: "PeerChannel", channelId: "99" },
      replyTo: { replyToMsgId: 3 },
      media: {
        className: "MessageMediaDocument",
        document: { attributes: [{ className: "DocumentAttributeAudio", voice: true }] },
      },
      fwdFrom: { fromName: "Pat" },
    }, { maxChars: 8 });
    assert.ok(summary);
    assert.equal(summary?.truncated, true);
    assert.equal(summary?.text.length, 8);
    assert.equal(summary?.chat_id, "-10099");
    assert.equal(summary?.sender_id, "42");
    assert.equal(summary?.reply_to_message_id, 3);
    assert.equal(summary?.media, "voice");
    assert.equal(summary?.forwarded, true);
    assert.equal(peerId({ className: "PeerChat", chatId: 5 }), "-5");
    assert.equal(mediaKind({ className: "MessageMediaPhoto" }), "photo");
    assert.equal(dialogKind({ isUser: false, isGroup: true, isChannel: true }), "group");
  });

  it("spaces calls and retries a short flood wait once", async () => {
    const sleeps: number[] = [];
    let now = 0;
    const interval = new MinInterval(100, () => now, async (ms) => {
      sleeps.push(ms);
      now += ms;
    });
    await interval.wait();
    await interval.wait();
    assert.deepEqual(sleeps, [100]);

    let attempts = 0;
    const waited: number[] = [];
    const value = await withFloodRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw { name: "FloodWaitError", errorMessage: "FLOOD_WAIT_2", seconds: 2 };
        }
        return "ok";
      },
      { maxAutoWaitSeconds: 3, sleep: async (ms) => { waited.push(ms); } },
    );
    assert.equal(value, "ok");
    assert.deepEqual(waited, [2000]);
    assert.equal(attempts, 2);

    await assert.rejects(
      () =>
        withFloodRetry(async () => {
          throw { name: "FloodWaitError", errorMessage: "FLOOD_WAIT_40", seconds: 40 };
        }, { maxAutoWaitSeconds: 3, sleep: async () => undefined }),
      (err: unknown) => (err as { code?: string }).code === "FLOOD_WAIT" && (err as { retryAfterSeconds?: number }).retryAfterSeconds === 40,
    );
  });
});
