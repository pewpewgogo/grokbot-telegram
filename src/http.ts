import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { TelegramAccount } from "./account.js";
import type { AppConfig } from "./config.js";
import { isLoopbackHost } from "./config.js";
import type { ClosableGateway } from "./domain.js";
import { TelegramToolError } from "./errors.js";
import { buildServer } from "./server.js";
import type { WriteControls } from "./tools/writes.js";

export interface HttpHandle {
  port: number;
  close(): Promise<void>;
}

export function startHttp(
  config: AppConfig,
  gateway: ClosableGateway,
  writes?: WriteControls,
  account?: TelegramAccount,
): Promise<HttpHandle> {
  const token = config.authToken;
  if (!token) {
    return Promise.reject(
      new TelegramToolError("CONFIG", "The HTTP transport requires TELEGRAM_MCP_AUTH_TOKEN."),
    );
  }
  const expectedHeader = `Bearer ${token}`;
  const handler = createMcpHandler(() => buildServer(gateway, writes, account));
  const nodeHandler = toNodeHandler(handler);
  const loopback = isLoopbackHost(config.host);
  const validateHost = loopback ? localhostHostValidation() : undefined;
  const validateOrigin = loopback ? localhostOriginValidation() : undefined;

  const server = createServer((req, res) => {
    void route(req, res);
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (validateHost && !validateHost(req, res)) return;
      if (validateOrigin && !validateOrigin(req, res)) return;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, service: "telegram-user" });
        return;
      }
      if (!authorize(req, res, expectedHeader)) return;
      if (url.pathname !== "/mcp") {
        sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "MCP endpoint is /mcp." } });
        return;
      }
      await nodeHandler(req, res);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: { code: "INTERNAL", message: "Request failed." } });
      }
    }
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : config.port;
      resolve({
        port,
        close: async () => {
          await handler.close();
          await closeServer(server);
          await gateway.close();
          await account?.release();
        },
      });
    });
  });
}

function authorize(req: IncomingMessage, res: ServerResponse, expected: string): boolean {
  const header = req.headers.authorization;
  const presented = typeof header === "string" ? header : "";
  const presentedBuffer = Buffer.from(presented);
  const expectedBuffer = Buffer.from(expected);
  const matches =
    presentedBuffer.length === expectedBuffer.length && timingSafeEqual(presentedBuffer, expectedBuffer);
  if (matches) return true;
  sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "Bearer token required." } });
  return false;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
