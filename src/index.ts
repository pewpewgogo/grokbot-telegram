import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { TelegramToolError } from "./errors.js";
import { startHttp } from "./http.js";
import { log } from "./logger.js";
import { openGateway } from "./mtproto/gateway.js";
import { buildServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const gateway = openGateway(config);

  if (config.transport === "http") {
    const http = await startHttp(config, gateway);
    log("info", "telegram-user mcp listening", {
      transport: "http",
      mtproto: config.mtproto,
      host: config.host,
      port: http.port,
    }, config.secrets);
    const shutdown = (): void => {
      void http.close().finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  log("info", "telegram-user mcp listening", { transport: "stdio", mtproto: config.mtproto }, config.secrets);
  const handle = serveStdio(() => {
    const server = buildServer(gateway);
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
