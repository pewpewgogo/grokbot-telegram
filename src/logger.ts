import { redactLog } from "./redact.js";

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
