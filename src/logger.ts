import { redactLog, redactSecrets } from "./redact.js";

export type LogLevelName = "info" | "error";

export function log(
  level: LogLevelName,
  message: string,
  fields?: Record<string, string | number | boolean>,
  secrets: readonly string[] = [],
): void {
  const line = redactLog(JSON.stringify({ level, message, ...fields }), secrets);
  console.error(line);
}

/**
 * The line written once at startup. It carries the data directory, for the
 * owner, and `log` would blank a long path: to it, a hundred characters with no
 * dot or space look like a session. The environment's secrets are still removed,
 * and the line holds nothing that came from Telegram or from a tool call.
 */
export function logStartup(fields: Record<string, string | number | boolean>, secrets: readonly string[] = []): void {
  console.error(redactSecrets(JSON.stringify({ level: "info", message: "telegram-user mcp listening", ...fields }), secrets));
}
