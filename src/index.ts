import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { TelegramToolError } from "./errors.js";
import { startHttp } from "./http.js";
import { log } from "./logger.js";
import { createRuntime } from "./runtime.js";
import { buildServer } from "./server.js";

async function main(): Promise<void> {
  // The runtime holds the deny list, the write controls and the account, already wired together.
  const runtime = await createRuntime(process.env);
  const { config, gateway, writes } = runtime;

  if (config.transport === "http") {
    const http = await startHttp(config, gateway, writes, runtime.account);
    log(
      "info",
      "telegram-user mcp listening",
      {
        transport: "http",
        mtproto: config.mtproto,
        host: config.host,
        port: http.port,
        writes: Boolean(writes),
        login_tools: config.loginTools,
        // For the owner: this is where the session and the account record are. It is not in any tool result.
        data_dir: config.dataDir,
      },
      config.secrets,
    );
    const shutdown = (): void => {
      void http
        .close()
        .then(() => runtime.close())
        .finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  log(
    "info",
    "telegram-user mcp listening",
    {
      transport: "stdio",
      mtproto: config.mtproto,
      writes: Boolean(writes),
      login_tools: config.loginTools,
      // For the owner: this is where the session and the account record are. It is not in any tool result.
      data_dir: config.dataDir,
    },
    config.secrets,
  );
  const handle = serveStdio(() => {
    const server = buildServer(gateway, writes, runtime.account);
    // The Telegram socket keeps the process alive after the host closes stdin.
    server.server.onclose = () => {
      void runtime.close();
    };
    return server;
  });
  const shutdown = (): void => {
    void runtime.close().finally(() => {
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
