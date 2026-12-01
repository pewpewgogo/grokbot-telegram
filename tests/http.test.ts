import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClosableGateway } from "../src/domain.ts";
import { startHttp } from "../src/http.ts";
import type { AppConfig } from "../src/config.ts";

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    apiId: 1,
    apiHash: "hash-value-not-used",
    stringSession: "1".repeat(20),
    dataDir: "/tmp/telegram-user-mcp-test",
    transport: "http",
    host: "127.0.0.1",
    port: 0,
    minIntervalMs: 0,
    floodRetryMaxSeconds: 0,
    dialogScanCap: 20,
    mtproto: "tcp",
    chatDenylist: ["777000"],
    secrets: ["hash-value-not-used"],
    ...overrides,
  };
}

function gateway(): ClosableGateway {
  return {
    getMe: async () => ({ id: "1", bot: false, premium: false }),
    listDialogs: async () => ({ dialogs: [] }),
    listUnread: async () => ({ dialogs: [] }),
    readMessages: async () => ({ messages: [] }),
    searchMessages: async () => ({ messages: [] }),
    getChatInfo: async () => ({ id: "1", kind: "user", title: "Ada" }),
    listContacts: async () => ({ contacts: [], truncated: false }),
    resolveUsername: async () => ({ id: "1", kind: "user", title: "Ada" }),
    sendMessage: async (input) => ({ id: 1, chat: input.chat, text: input.text }),
    markRead: async (input) => ({ chat: input.chat, marked: true }),
    forwardMessage: async (input) => ({ id: 2, ...input }),
    getChannelPosts: async () => ({ messages: [] }),
    close: async () => undefined,
  };
}

const TOKEN = "test-token-value-0123456789abcdef";

describe("http transport", () => {
  it("serves health without a token and requires a bearer token on /mcp", async () => {
    const open = await startHttp(config({ authToken: TOKEN }), gateway());
    try {
      const health = await fetch(`http://127.0.0.1:${open.port}/health`);
      assert.equal(health.status, 200);
      const body = await health.json() as { ok?: boolean };
      assert.equal(body.ok, true);

      const missing = await fetch(`http://127.0.0.1:${open.port}/mcp`, { method: "POST" });
      assert.equal(missing.status, 401);

      const wrong = await fetch(`http://127.0.0.1:${open.port}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer other-token-value-0123456789abcd" },
      });
      assert.equal(wrong.status, 401);

      const unknown = await fetch(`http://127.0.0.1:${open.port}/nope`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(unknown.status, 404);

      const listed = await fetch(`http://127.0.0.1:${open.port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(listed.status, 200);
      assert.match(await listed.text(), /"name":"get_me"/);
    } finally {
      await open.close();
    }
  });

  it("refuses to start without a token, even on loopback", async () => {
    await assert.rejects(() => startHttp(config(), gateway()), /TELEGRAM_MCP_AUTH_TOKEN/);
  });
});
