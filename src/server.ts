import { McpServer } from "@modelcontextprotocol/server";
import { SERVER_NAME, VERSION } from "./constants.js";
import type { TelegramGateway } from "./domain.js";
import { registerTools } from "./tools/register.js";

export function buildServer(gateway: TelegramGateway): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerTools(server, gateway);
  return server;
}
