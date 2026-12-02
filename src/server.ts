import { McpServer } from "@modelcontextprotocol/server";
import type { TelegramAccount } from "./account.js";
import { SERVER_NAME, VERSION } from "./constants.js";
import type { TelegramGateway } from "./domain.js";
import { registerLoginTools } from "./tools/login.js";
import { registerTools } from "./tools/register.js";
import type { WriteControls } from "./tools/writes.js";

/**
 * Builds one MCP server. It is called again for every stdio session and every HTTP
 * request, so anything that has to outlive a single call (the gateway, the write
 * controls, and the login state) is passed in. Login tools are omitted when no
 * account is passed, which keeps callers that only exercise messaging unchanged.
 */
export function buildServer(gateway: TelegramGateway, writes?: WriteControls, account?: TelegramAccount): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerTools(server, gateway, writes);
  // Registers login_status, and the tools that sign in and log out only when the owner turned them on.
  if (account) registerLoginTools(server, account);
  return server;
}
