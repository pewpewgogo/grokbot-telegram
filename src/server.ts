import { McpServer } from "@modelcontextprotocol/server";
import { SERVER_NAME, VERSION } from "./constants.js";
import type { TelegramGateway } from "./domain.js";
import { registerTools } from "./tools/register.js";
import type { WriteControls } from "./tools/writes.js";

/**
 * Builds one MCP server. It is called again for every stdio session and every HTTP
 * request, so anything that has to outlive a single call (the gateway, and the
 * write controls with their drafts and send budget) is passed in.
 */
export function buildServer(gateway: TelegramGateway, writes?: WriteControls): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerTools(server, gateway, writes);
  return server;
}
