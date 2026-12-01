import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { guardChats } from "./chat-guard.js";
import { loadConfig } from "./config.js";
import { TelegramToolError } from "./errors.js";
import { startHttp } from "./http.js";
import { log } from "./logger.js";
import { openGateway } from "./mtproto/gateway.js";
import { buildServer } from "./server.js";
import { WriteControls } from "./tools/writes.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  // Every tool goes through the deny list, so no tool can reach a blocked chat.
  const gateway = guardChats(openGateway(config), config.chatDenylist);
  // Without TELEGRAM_ENABLE_WRITES there are no write controls, and without them
  // the send, forward, and mark-read tools are never registered.
  const writes = config.writes
    ? new WriteControls(config.writes, gateway, {
        audit: (entry) => log("info", "telegram write", entry, config.secrets),
      })
    : undefined;

  if (config.transport === "http") {
    const http = await startHttp(config, gateway, writes);
    log("info", "telegram-user mcp listening", {
      transport: "http",
      mtproto: config.mtproto,
      host: config.host,
      port: http.port,
      writes: Boolean(writes),
    }, config.secrets);
    const shutdown = (): void => {
      void http.close().finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  log(
    "info",
    "telegram-user mcp listening",
    { transport: "stdio", mtproto: config.mtproto, writes: Boolean(writes) },
    config.secrets,
  );
  const handle = serveStdio(() => {
    const server = buildServer(gateway, writes);
    // The Telegram socket keeps the process alive after the host closes stdin.
    server.server.onclose = () => {
      void gateway.close();
    };
    return server;
  });
  const shutdown = (): void => {
    void gateway.close().finally(() => {
      void handle.close();
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err: unknown) => {
  const message = err instanceof TelegramToolError ? err.message : "Startup failed.";
  log("error", message);
  process.exitCode = 1;
});
