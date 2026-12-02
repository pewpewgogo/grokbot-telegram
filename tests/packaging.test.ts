// How the server gets started: the two plugin manifests and the Docker image.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

interface McpConfig {
  mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
}

describe("plugin manifests", () => {
  // A host does not have to start the server in the plugin directory, and Grok Build
  // passes it no working directory. A relative script path is then looked up wherever
  // the server does start. If that is the project that is open, whatever is found
  // there is started with the Telegram session in its environment.
  const launchers: [file: string, root: string][] = [
    [".mcp.json", "${GROK_PLUGIN_ROOT}"],
    ["mcp.json", "${CURSOR_PLUGIN_ROOT}"],
  ];

  for (const [file, root] of launchers) {
    it(`${file} starts the launcher by a path inside the installed plugin`, () => {
      const server = (JSON.parse(read(file)) as McpConfig).mcpServers["telegram-user"];
      assert.ok(server);
      assert.equal(server.command, "node");
      assert.deepEqual(server.args, [`${root}/bin/start.mjs`]);
      assert.ok(server.env.TELEGRAM_STRING_SESSION, "this is the process that receives the session");
    });
  }

  // A setup field reaches the server only if the launcher passes it, and a host shows
  // a field only if the manifest declares it. A variable missing from either place is
  // a setting the owner cannot change, which matters most for the ones that are off
  // unless set.
  it("declares every variable the launchers pass, and passes the same ones from both", () => {
    const env = (file: string): Record<string, string> =>
      ((JSON.parse(read(file)) as McpConfig).mcpServers["telegram-user"] as { env: Record<string, string> }).env;
    const manifest = JSON.parse(read(".cursor-plugin/plugin.json")) as { variables: { properties: Record<string, unknown> } };
    const declared = Object.keys(manifest.variables.properties);
    for (const [name, value] of Object.entries(env("mcp.json"))) {
      assert.equal(value, `\${${name}}`);
      assert.ok(declared.includes(name), `${name} is declared in the manifest`);
    }
    assert.deepEqual(Object.keys(env(".mcp.json")).sort(), Object.keys(env("mcp.json")).sort());
    assert.deepEqual(declared.filter((name) => !(name in env("mcp.json"))), []);
    assert.ok(declared.includes("TELEGRAM_ENABLE_LOGIN_TOOLS"));
  });
});

describe("Dockerfile", () => {
  const stages = new Map<string, string[]>();
  let current: string[] = [];
  for (const line of read("Dockerfile").split("\n")) {
    const from = /^FROM\s+(\S+)\s+AS\s+(\S+)/i.exec(line);
    if (from) {
      current = [line];
      stages.set(from[2] as string, current);
    } else {
      current.push(line);
    }
  }
  const copies = (stage: string, name: string): number =>
    (stages.get(stage) ?? []).findIndex((line) => /^COPY\s/.test(line) && !line.includes("--from=") && line.includes(name));

  it("builds every stage from the same Node image", () => {
    const images = [...stages.values()].map((lines) => /^FROM\s+(\S+)/i.exec(lines[0] ?? "")?.[1]);
    assert.equal(images.length, 3);
    assert.equal(new Set(images).size, 1);
  });

  it("keeps package.json in the build stage, where the build and the runtime stage read it", () => {
    // A `RUN --mount=type=bind` file is gone when that step ends, so it has to be copied in as well.
    const build = stages.get("build") ?? [];
    const copied = copies("build", "package.json");
    const built = build.findIndex((line) => /^RUN\s+npm run build/.test(line));
    assert.ok(copied >= 0, "package.json is copied into the build stage");
    assert.ok(built > copied, "and it is there before npm run build");
    assert.ok(
      (stages.get("runtime") ?? []).some((line) => /^COPY\s.*--from=build\s.*\/src\/package\.json/.test(line)),
      "the runtime stage takes it from the build stage",
    );
  });
});
