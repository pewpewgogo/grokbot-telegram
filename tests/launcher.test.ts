import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/start.mjs", import.meta.url));
const session = "s".repeat(40);

/**
 * Stands in for npm. It records how it was called and which Telegram variables it
 * could see. `ci` leaves the dependency the launcher looks for, and `run build`
 * writes a build for the version in package.json.
 */
const STUB_NPM = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
const telegram = Object.keys(process.env).filter((key) => key.toUpperCase().startsWith("TELEGRAM_"));
fs.appendFileSync(process.env.STUB_NPM_LOG, JSON.stringify({ args, telegram }) + "\\n");
if (args.startsWith("ci")) {
  fs.mkdirSync("node_modules/teleproto", { recursive: true });
  fs.writeFileSync("node_modules/teleproto/package.json", "{}");
}
if (args === "run build") {
  const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  fs.mkdirSync("dist", { recursive: true });
  fs.writeFileSync("dist/constants.js", "export const VERSION = " + JSON.stringify(version) + ";\\n");
  fs.writeFileSync("dist/index.js", ${JSON.stringify(serverSource())});
}
`;

/** Stands in for the built server: says which build ran and whether it got the session. */
function serverSource(): string {
  return [
    'import { VERSION } from "./constants.js";',
    'const seen = process.env.TELEGRAM_STRING_SESSION ? "session" : "no session";',
    "process.stdout.write(`server ${VERSION} ${seen}\\n`);",
    "",
  ].join("\n");
}

interface NpmCall {
  args: string;
  telegram: string[];
}

interface Launch {
  code: number | null;
  stdout: string;
  stderr: string;
}

const created: string[] = [];
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

/**
 * A plugin directory. By default it holds a build made by hand, as `npm run build`
 * leaves one: newer than everything it was made from, with nothing recorded about it.
 * With `built: false` it is a fresh checkout, and the launcher makes the build.
 */
function makePlugin(options: { built?: boolean } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "telegram-launcher-"));
  created.push(home);
  const root = path.join(home, "plugin");
  const stub = path.join(home, "stub");
  const log = path.join(home, "npm.log");
  const file = (relative: string) => path.join(root, relative);

  /** Sets a file's modification time to this many seconds before now. Negative is the future. */
  const age = (relative: string, secondsAgo: number) => {
    const when = new Date(Date.now() - secondsAgo * 1000);
    utimesSync(file(relative), when, when);
  };
  const write = (relative: string, text: string, secondsAgo: number) => {
    mkdirSync(path.dirname(file(relative)), { recursive: true });
    writeFileSync(file(relative), text);
    age(relative, secondsAgo);
  };
  /**
   * What `npm run build` leaves behind when someone runs it themselves. `compiledFrom`
   * stands for the source it was compiled from, since changed source compiles to
   * changed output.
   */
  const buildByHand = (secondsAgo: number, compiledFrom = "") => {
    write("dist/constants.js", 'export const VERSION = "1.0.0";\n', secondsAgo);
    write("dist/index.js", `${serverSource()}${compiledFrom ? `// ${compiledFrom}\n` : ""}`, secondsAgo);
  };

  mkdirSync(path.join(root, "bin"), { recursive: true });
  copyFileSync(launcher, file("bin/start.mjs"));
  write("package.json", JSON.stringify({ name: "fixture", version: "1.0.0", type: "module" }), 300);
  write("package-lock.json", "{}", 300);
  write("tsconfig.json", "{}", 300);
  write("src/index.ts", "export {};\n", 300);
  if (options.built !== false) {
    write("node_modules/teleproto/package.json", "{}", 200);
    buildByHand(200);
    write("dist/removed-module.js", "export {};\n", 200);
  }

  mkdirSync(stub);
  writeFileSync(path.join(stub, "npm"), STUB_NPM);
  chmodSync(path.join(stub, "npm"), 0o755);
  writeFileSync(log, "");

  /** Starts the launcher of this plugin, or of a copy of it at `at`. */
  const launch = (env: Record<string, string> = {}, at: string = root): Promise<Launch> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(at, "bin", "start.mjs")], {
        env: {
          PATH: [stub, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
          STUB_NPM_LOG: log,
          TELEGRAM_STRING_SESSION: session,
          TELEGRAM_API_HASH: "h".repeat(32),
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
    });

  const npmCalls = (): string[] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as NpmCall).args);
  const telegramSeenByNpm = (): string[] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => (JSON.parse(line) as NpmCall).telegram);

  return { home, root, file, write, age, buildByHand, launch, npmCalls, telegramSeenByNpm };
}

/** A plugin whose build the launcher made on a first launch, which leaves a record of it. */
async function launcherBuilt() {
  const plugin = makePlugin({ built: false });
  const first = await plugin.launch();
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(plugin.npmCalls(), [INSTALL, BUILD]);
  return plugin;
}

const INSTALL = "ci --ignore-scripts";
const BUILD = "run build";
const NO_INSTALL = { TELEGRAM_MCP_SKIP_INSTALL: "1" };
const RAN = "server 1.0.0 session\n";

// The launcher starts npm by name, which needs a POSIX executable here.
describe("bin/start.mjs", { skip: process.platform === "win32" }, () => {
  it("installs on first launch without install scripts and without the Telegram variables", async () => {
    const plugin = makePlugin({ built: false });
    const result = await plugin.launch();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /first launch/);
    assert.deepEqual(plugin.npmCalls(), [INSTALL, BUILD]);
    assert.deepEqual(plugin.telegramSeenByNpm(), []);
    // The server itself still gets the session.
    assert.equal(result.stdout, RAN);

    assert.equal((await plugin.launch()).stdout, RAN);
    assert.equal((await plugin.launch(NO_INSTALL)).stdout, RAN);
    assert.equal(plugin.npmCalls().length, 2);
  });

  it("rebuilds a build from another version, whatever the file dates say", async () => {
    const plugin = makePlugin();
    // What copying a release over an install leaves behind when the copy keeps file dates.
    plugin.write("package.json", JSON.stringify({ name: "fixture", version: "1.1.0", type: "module" }), 300);

    const result = await plugin.launch();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /reinstalling dependencies and rebuilding/);
    assert.equal(result.stdout, "server 1.1.0 session\n");
    assert.deepEqual(plugin.npmCalls(), [INSTALL, BUILD]);
    assert.deepEqual(plugin.telegramSeenByNpm(), []);
    assert.equal(existsSync(plugin.file("dist/removed-module.js")), false);

    assert.equal((await plugin.launch()).stdout, "server 1.1.0 session\n");
    assert.equal(plugin.npmCalls().length, 2);
  });

  it("refuses to install or build when that is switched off", async () => {
    const missing = makePlugin({ built: false });
    const refused = await missing.launch(NO_INSTALL);
    assert.equal(refused.code, 1);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /dependencies or dist\/ are missing/);
    assert.match(refused.stderr, /npm ci --ignore-scripts && npm run build/);
    assert.deepEqual(missing.npmCalls(), []);
  });

  describe("a build the launcher made", () => {
    it("is rebuilt when the source changes, even if the changed file carries an older date", async () => {
      const plugin = await launcherBuilt();
      // An update that keeps the dates of the files it brings, all older than the build.
      plugin.write("src/index.ts", "export const changed = true;\n", 900);

      const refused = await plugin.launch(NO_INSTALL);
      assert.equal(refused.code, 1);
      assert.equal(refused.stdout, "");
      assert.match(refused.stderr, /dist\/ was not built from the plugin files as they are now/);
      assert.equal(plugin.npmCalls().length, 2);

      const rebuilt = await plugin.launch();
      assert.equal(rebuilt.code, 0, rebuilt.stderr);
      assert.match(rebuilt.stderr, /changed since the last build, rebuilding/);
      assert.deepEqual(plugin.npmCalls(), [INSTALL, BUILD, BUILD]);

      assert.equal((await plugin.launch(NO_INSTALL)).stdout, RAN);
      assert.equal(plugin.npmCalls().length, 3);
    });

    it("is reinstalled when package-lock.json changes", async () => {
      const plugin = await launcherBuilt();
      plugin.write("package-lock.json", '{"changed":true}', 900);
      const result = await plugin.launch();
      assert.match(result.stderr, /reinstalling dependencies and rebuilding/);
      assert.deepEqual(plugin.npmCalls(), [INSTALL, BUILD, INSTALL, BUILD]);
      await plugin.launch();
      assert.equal(plugin.npmCalls().length, 4);
    });

    it("starts as it is in a copy that did not keep the file dates", async () => {
      const plugin = await launcherBuilt();
      const copy = path.join(plugin.home, "copy");
      // Every file in the copy is dated now, in whatever order the copy wrote them.
      cpSync(plugin.root, copy, { recursive: true });

      const result = await plugin.launch(NO_INSTALL, copy);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, RAN);
      assert.equal(plugin.npmCalls().length, 2);
    });

    it("is not rebuilt for a touched file or a dotfile next to the source", async () => {
      const plugin = await launcherBuilt();
      plugin.age("src/index.ts", -3600);
      plugin.write("src/.DS_Store", "", 0);
      assert.equal((await plugin.launch(NO_INSTALL)).stdout, RAN);
      assert.equal(plugin.npmCalls().length, 2);
    });

    it("does not let a file dated in the future hide a later change", async () => {
      const plugin = makePlugin();
      plugin.age("src/index.ts", -3600);
      await plugin.launch();
      assert.deepEqual(plugin.npmCalls(), [BUILD]);
      // The odd date is not a reason to build again and again.
      assert.equal((await plugin.launch(NO_INSTALL)).stdout, RAN);
      assert.equal(plugin.npmCalls().length, 1);

      // A change dated now is older than the file from the future, and still counts.
      plugin.write("src/later.ts", "export const later = true;\n", 0);
      assert.equal((await plugin.launch(NO_INSTALL)).code, 1);
      await plugin.launch();
      assert.deepEqual(plugin.npmCalls(), [BUILD, BUILD]);
    });
  });

  // Nothing records what a hand-made build was made from, so the launcher goes by
  // file dates for it: the build is current when no input is newer than its newest file.
  describe("a build made by hand", () => {
    it("starts without npm when it is newer than its source", async () => {
      const plugin = makePlugin();
      plugin.write("src/.DS_Store", "", 0);
      const result = await plugin.launch(NO_INSTALL);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, RAN);
      assert.deepEqual(plugin.npmCalls(), []);
      assert.ok(existsSync(plugin.file("dist/removed-module.js")));
    });

    it("is rebuilt once when the source is newer", async () => {
      const plugin = makePlugin();
      // What a git pull leaves behind: changed source, and the dist/ from before it.
      plugin.write("src/index.ts", "export const changed = true;\n", 100);

      const refused = await plugin.launch(NO_INSTALL);
      assert.equal(refused.code, 1);
      assert.equal(refused.stdout, "");
      assert.deepEqual(plugin.npmCalls(), []);

      const first = await plugin.launch();
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stderr, /changed since the last build, rebuilding/);
      assert.deepEqual(plugin.npmCalls(), [BUILD]);
      assert.deepEqual(plugin.telegramSeenByNpm(), []);
      assert.equal(existsSync(plugin.file("dist/removed-module.js")), false);

      assert.equal((await plugin.launch()).stdout, RAN);
      assert.equal(plugin.npmCalls().length, 1);
    });

    it("is reinstalled when package-lock.json is newer", async () => {
      const plugin = makePlugin();
      plugin.write("package-lock.json", '{"changed":true}', 100);
      const result = await plugin.launch();
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /reinstalling dependencies and rebuilding/);
      assert.deepEqual(plugin.npmCalls(), [INSTALL, BUILD]);
      await plugin.launch();
      assert.equal(plugin.npmCalls().length, 2);
    });

    it("replaces what the launcher recorded about its own earlier build", async () => {
      const plugin = await launcherBuilt();
      // Someone edits the source and runs the build themselves.
      plugin.write("src/index.ts", "export const changed = true;\n", 100);
      plugin.buildByHand(50, "changed");
      assert.equal((await plugin.launch(NO_INSTALL)).stdout, RAN);
      assert.equal(plugin.npmCalls().length, 2);

      // From here it is a hand-made build like any other.
      plugin.write("src/index.ts", "export const changedAgain = true;\n", 10);
      assert.equal((await plugin.launch(NO_INSTALL)).code, 1);
      assert.equal(plugin.npmCalls().length, 2);
    });
  });
});
