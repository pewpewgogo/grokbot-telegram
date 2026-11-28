import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TelegramClient } from "teleproto";
import {
  createClient,
  isBrokenTcpHandshake,
  openMtprotoClient,
  parseMtprotoTransport,
  type MtprotoClientConfig,
} from "../src/mtproto/client.ts";

const base: MtprotoClientConfig = {
  apiId: 1,
  apiHash: "hash-value",
  stringSession: "",
  mtproto: "tcp",
};

describe("MTProto transport", () => {
  it("defaults to tcp and accepts websocket", () => {
    assert.equal(parseMtprotoTransport(undefined), "tcp");
    assert.equal(parseMtprotoTransport("  "), "tcp");
    assert.equal(parseMtprotoTransport("websocket"), "websocket");
    assert.throws(() => parseMtprotoTransport("wss"), /tcp or websocket/);
  });

  it("selects a WebSocket route only when asked", async () => {
    const tcp = createClient(base);
    const websocket = createClient({ ...base, mtproto: "websocket" });
    assert.equal(tcp._transport.webSocket, undefined);
    assert.equal(websocket._transport.webSocket, true);
    assert.equal(tcp._connectionRetries, 5);
    await tcp.disconnect();
    await websocket.disconnect();
  });

  it("retries a rejected TCP handshake over WebSocket without logging the packet", async () => {
    const seen: TelegramClient[] = [];
    const notes: string[] = [];
    const opened = await openMtprotoClient(
      base,
      async (client) => {
        seen.push(client);
        if (seen.length === 1) throw new Error("Invalid intermediate packet length: 1195725856");
        return "ready";
      },
      (message) => notes.push(message),
    );
    assert.equal(opened.result, "ready");
    assert.equal(opened.mtproto, "websocket");
    assert.equal(seen[0]?._transport.webSocket, undefined);
    assert.equal(seen[0]?._connectionRetries, 1);
    assert.equal(seen[1]?._transport.webSocket, true);
    assert.equal(seen[1]?._connectionRetries, 5);
    assert.match(notes.join("\n"), /WebSocket/);
    assert.doesNotMatch(notes.join("\n"), /1195725856/);
    await opened.client.disconnect();
  });

  it("does not switch transports for other failures or for an explicit WebSocket", async () => {
    const tcpClients: TelegramClient[] = [];
    await assert.rejects(
      () =>
        openMtprotoClient(
          base,
          async (client) => {
            tcpClients.push(client);
            throw new Error("connection timed out");
          },
          () => {
            throw new Error("fallback should not run");
          },
        ),
      /connection timed out/,
    );
    assert.equal(tcpClients.length, 1);

    let websocketAttempts = 0;
    await assert.rejects(
      () =>
        openMtprotoClient(
          { ...base, mtproto: "websocket" },
          async () => {
            websocketAttempts += 1;
            throw new Error("Invalid intermediate packet length: 4");
          },
          () => {
            throw new Error("fallback should not run");
          },
        ),
      /Invalid intermediate packet length/,
    );
    assert.equal(websocketAttempts, 1);
    assert.equal(isBrokenTcpHandshake(new Error("SESSION_REVOKED")), false);
    assert.equal(
      isBrokenTcpHandshake({ cause: new Error("Invalid full packet length: 12") }),
      true,
    );
  });
});