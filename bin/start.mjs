#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "dist", "index.js");
const dependency = path.join(root, "node_modules", "teleproto", "package.json");
const secretKeys = [
  "TELEGRAM_API_HASH",
  "TELEGRAM_STRING_SESSION",
  "TELEGRAM_MCP_AUTH_TOKEN",
  "TELEGRAM_2FA_PASSWORD",
  "TELEGRAM_PHONE",
  "TELEGRAM_CODE",
];

function scrub(text) {
  let out = text;
  for (const key of secretKeys) {
    const value = process.env[key];
    if (value && value.length >= 6) out = out.split(value).join("[redacted]");
  }
  return out;
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => process.stderr.write(scrub(String(chunk))));
    child.stderr.on("data", (chunk) => process.stderr.write(scrub(String(chunk))));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with status ${code ?? "unknown"}`));
    });
  });
}

if (!existsSync(entry) || !existsSync(dependency)) {
  if (process.env.TELEGRAM_MCP_SKIP_INSTALL === "1") {
    process.stderr.write("telegram-user: dependencies or dist/ are missing. Run npm ci && npm run build in the plugin directory.\n");
    process.exit(1);
  }
  process.stderr.write("telegram-user: first launch is installing dependencies and building.\n");
  await run("npm", ["ci"]);
  await run("npm", ["run", "build"]);
}

const child = spawn(process.execPath, [entry], {
  cwd: root,
  env: process.env,
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
