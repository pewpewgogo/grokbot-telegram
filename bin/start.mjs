#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const entry = path.join(dist, "index.js");
const buildRecord = path.join(dist, ".built");
const dependency = path.join(root, "node_modules", "teleproto", "package.json");
const manifest = path.join(root, "package.json");
const lockfile = path.join(root, "package-lock.json");
/** What `npm run build` compiles from. A change in any of these makes dist/ stale. */
const buildInputs = [path.join(root, "src"), path.join(root, "tsconfig.json"), manifest];
const REBUILD_HINT = "Run npm ci --ignore-scripts && npm run build in the plugin directory.";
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

/**
 * Environment for the install and build steps. They run third-party code and never
 * need the Telegram session, api hash, or auth token, so those are left out.
 */
function buildEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("TELEGRAM_")),
  );
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: buildEnv(),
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

/**
 * Calls `visit` for each file among the given paths and under the given directories,
 * in a fixed order. Dotfiles are skipped, so a file that a file manager or an editor
 * drops next to the source does not count. A link to a directory is not followed.
 */
function eachFile(targets, visit) {
  for (const target of targets) {
    let stats;
    try {
      stats = statSync(target);
    } catch {
      continue;
    }
    if (stats.isFile()) {
      visit(target, stats);
    } else if (stats.isDirectory() && !lstatSync(target).isSymbolicLink()) {
      const names = readdirSync(target).filter((name) => !name.startsWith(".")).sort();
      eachFile(names.map((name) => path.join(target, name)), visit);
    }
  }
}

/**
 * A digest of the names and contents of the files. Two trees with the same digest
 * hold the same files, whatever their dates and wherever they were copied to.
 * Returns undefined when a file cannot be read.
 */
function fingerprint(targets) {
  const hash = createHash("sha256");
  try {
    eachFile(targets, (file) => {
      hash.update(path.relative(root, file).split(path.sep).join("/"));
      hash.update("\0");
      hash.update(readFileSync(file));
      hash.update("\0");
    });
  } catch {
    return undefined;
  }
  return hash.digest("hex");
}

/** Newest modification time, in milliseconds, among the files. 0 when there are none. */
function newestChange(targets) {
  let newest = 0;
  try {
    eachFile(targets, (_file, stats) => {
      newest = Math.max(newest, stats.mtimeMs);
    });
  } catch {
    // A directory that cannot be listed counts for nothing here.
  }
  return newest;
}

function packageVersion() {
  try {
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  } catch {
    return undefined;
  }
}

/** The version the existing build was compiled from, or undefined when that cannot be read. */
async function builtVersion() {
  try {
    const built = await import(pathToFileURL(path.join(dist, "constants.js")).href);
    return typeof built.VERSION === "string" ? built.VERSION : undefined;
  } catch {
    return undefined;
  }
}

/** What the launcher wrote down about the build it last made, if it made one. */
function readBuildRecord() {
  try {
    const record = JSON.parse(readFileSync(buildRecord, "utf8"));
    return record !== null && typeof record === "object" ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Works out what has to run before the server can start.
 *
 * dist/ and node_modules/ are not tracked by git, so a plugin directory that was
 * updated in place still holds the build made before the update. Starting it would
 * keep the old code running behind the new skills and docs.
 *
 * When the launcher builds, it records a digest of what it built from and of what it
 * built. As long as dist/ still matches that record, the question is settled by
 * content: the build is current when the source and the lockfile have the digests
 * recorded for them. File dates play no part, so a copy, a checkout, or a clock that
 * is wrong cannot hide a change or invent one.
 *
 * A dist/ that does not match the record was built by hand, and nothing says what
 * from. For that case only, the launcher falls back to file dates: the build is
 * current when nothing it is compiled from is newer than its newest file.
 */
async function plan() {
  if (!existsSync(entry) || !existsSync(dependency)) return { first: true, install: true, build: true };
  const built = await builtVersion();
  if (built === undefined || built !== packageVersion()) return { first: false, install: true, build: true };

  const record = readBuildRecord();
  const output = fingerprint([dist]);
  if (record && output !== undefined && record.output === output) {
    const install = record.lock !== fingerprint([lockfile]);
    return { first: false, install, build: install || record.source !== fingerprint(buildInputs) };
  }

  const builtAt = newestChange([dist]);
  const install = newestChange([lockfile]) > builtAt;
  return { first: false, install, build: install || newestChange(buildInputs) > builtAt };
}

const needs = await plan();
if (needs.build) {
  if (process.env.TELEGRAM_MCP_SKIP_INSTALL === "1") {
    process.stderr.write(
      needs.first
        ? `telegram-user: dependencies or dist/ are missing. ${REBUILD_HINT}\n`
        : `telegram-user: dist/ was not built from the plugin files as they are now. ${REBUILD_HINT}\n`,
    );
    process.exit(1);
  }
  if (needs.first) {
    process.stderr.write("telegram-user: first launch is installing dependencies and building.\n");
  } else {
    const steps = needs.install ? "reinstalling dependencies and rebuilding" : "rebuilding";
    process.stderr.write(`telegram-user: the plugin files changed since the last build, ${steps}.\n`);
  }
  // Taken before the build starts. If a file changes while it runs, the record
  // describes the older content and the next launch builds again.
  const source = fingerprint(buildInputs);
  const lock = fingerprint([lockfile]);
  // --ignore-scripts: dependency install scripts are not needed to build or run this server.
  if (needs.install) await run("npm", ["ci", "--ignore-scripts"]);
  // Start from an empty dist/ so nothing compiled from the old source can be loaded.
  rmSync(dist, { recursive: true, force: true });
  await run("npm", ["run", "build"]);
  try {
    const record = { version: packageVersion(), source, lock, output: fingerprint([dist]) };
    writeFileSync(buildRecord, `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    // Without the record the next launch goes by file dates. The build itself is in place.
  }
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
