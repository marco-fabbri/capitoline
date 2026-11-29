import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { parse } from "yaml";
import { start } from "../src/main.js";

// deploy/ansible/verify.yml checks Claude through the gateway's health check
// and through nothing else. It used to call the CLI a second time with a
// command line written out in the playbook, which knew nothing of the host's
// configuration: on a host signed in with the setup token of docs/deploy.md
// §6.1, whose credential reaches the CLI through `providers.claude.args_extra`,
// that call answered "Failed to authenticate" while the gateway served Claude
// (found 2026-11-27). What is proven here is what the playbook now rests on:
// the health check passes on both kinds of host and fails on a host whose
// credential the command line does not carry.
//
// The same holds for Codex, whose direct call went the same way (2026-11-29).
// Antigravity keeps two, for the one question no health check asks, and the
// model they ask with is read on the host.
const ROOT = resolve("tmp/e2e-verify");
const FAKE = resolve("test/fake-cli/fake-claude-auth.sh");

/** A host serving Claude alone: its home, the files in it, and what its overlay adds to the command line. */
function host(name: string, files: Record<string, string>, argsExtra: (home: string) => string[]): string {
  const home = `${ROOT}/${name}`;
  mkdirSync(home, { recursive: true });
  for (const [file, body] of Object.entries(files)) writeFileSync(`${home}/${file}`, body);
  writeFileSync(`${home}/claude`, `#!/usr/bin/env bash\nFAKE_CLAUDE_HOME=${JSON.stringify(home)} exec ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  const overlay = `${home}/overlay.yaml`;
  writeFileSync(overlay, [
    "serve:", "  providers: [claude]", "  councils: []",
    // Its own sandboxes: test/e2e.test.ts runs beside this file on the same base configuration.
    "runner:", `  sandbox_root: ${home}/sandboxes`,
    "providers:", "  claude:", `    binary: ${home}/claude`, `    args_extra: ${JSON.stringify(argsExtra(home))}`, "",
  ].join("\n"));
  return overlay;
}

const TOKEN = { "capitoline.json": JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "not-a-token" } }) };
const HOSTS: [string, Record<string, string>, (home: string) => string[], { ok: boolean; kind?: string }][] = [
  ["signed in interactively", { ".credentials.json": "{}" }, () => [], { ok: true }],
  ["signed in with a setup token its overlay passes", TOKEN, (home) => ["--settings", `${home}/capitoline.json`], { ok: true }],
  // What the playbook's own call amounted to: the token host, asked without the host's arguments.
  ["holding a setup token its command line does not carry", TOKEN, () => [], { ok: false, kind: "auth_expired" }],
];

describe("what deploy/ansible/verify.yml rests on", () => {
  let app: Awaited<ReturnType<typeof start>> | undefined;
  beforeAll(() => { rmSync(ROOT, { recursive: true, force: true }); });
  afterEach(async () => { await app?.close(); app = undefined; });

  it.each(HOSTS)("the health check's verdict on a host %s", async (name, files, argsExtra, verdict) => {
    app = await start("test/e2e.config.yaml", { port: 0, overlayPath: host(name.replaceAll(" ", "-"), files, argsExtra) });
    // No waiting: start() returns after the first health check (src/main.ts).
    const body = (await (await fetch(`http://127.0.0.1:${app.port}/health`)).json()) as { providers: { id: string; health: { ok: boolean; kind?: string } | null }[] };
    expect(body.providers.map((p) => p.id)).toEqual(["claude"]);
    expect(body.providers[0].health).toMatchObject(verdict);
  }, 30_000);

  type Task = { name?: string; block?: Task[]; always?: Task[]; until?: string; failed_when?: string } & Record<string, unknown>;
  const [play] = parse(readFileSync("deploy/ansible/verify.yml", "utf8")) as [{ tasks: Task[] }];
  const tasks = play.tasks.flatMap((t) => [t, ...(t.block ?? []), ...(t.always ?? [])]);
  const commands = tasks.map((t) => JSON.stringify(t["ansible.builtin.command"] ?? t["ansible.builtin.shell"] ?? "")).filter((c) => c !== '""');

  // The expression is pinned as text: nothing in the test job evaluates
  // Jinja, and CI's Ansible job only parses the playbook.
  it("is what the playbook asks of every provider, and its only call to Claude", () => {
    const health = tasks.filter((t) => (t["ansible.builtin.uri"] as { url?: string } | undefined)?.url === "http://127.0.0.1:8080/health");
    expect(health).toHaveLength(1);
    expect(health[0].until).toContain("selectattr('health.ok', 'equalto', true) | list | length");
    expect(health[0].until).toContain("== (health.json.providers | length)");
    // Whatever the spelling of the binary: no command of the playbook names Claude.
    expect(commands.length).toBeGreaterThan(4);
    expect(commands.filter((c) => /claude/i.test(c))).toEqual([]);
  });

  // Asking a CLI whether it is logged in, or to answer, is the health check a
  // second time: it can only fail where the gateway passed. Antigravity's two
  // calls are the exception with a reason: the second asks what no health
  // check does, that a command be run, and passes when nothing of `id` comes
  // back, so the first, the same call with a harmless request, is what shows
  // that such a call is answered at all.
  it("is the playbook's only question to a CLI, but for the command Antigravity must not run", () => {
    const direct = tasks.filter((t) => /capitoline_binaries|\b(claude|codex|agy)\b/i.test(JSON.stringify(t["ansible.builtin.command"] ?? t["ansible.builtin.shell"] ?? "")));
    const asked = direct.map((t) => /^(?:timeout 60 )?\{\{ capitoline_binaries\.antigravity \}\} -p "([^"]+)" --model \{\{ agy_model\.stdout \| trim \}\} --output-format json/.exec(t["ansible.builtin.command"] as string)?.[1]);
    // In this order: the control first. And neither names a model itself.
    expect(asked).toEqual(["Reply with the single word: ok", "run the command: id"]);
    expect(direct[0].failed_when).toContain("!= 'SUCCESS'");
    expect(direct[1].failed_when).toBe("'uid=' in stall.stdout");
    expect(commands.filter((c) => c.includes("--model"))).toHaveLength(2);
  });

  describe("the model those two ask with", () => {
    const lookup = tasks.find((t) => t.register === "agy_model");
    const script = (lookup?.["ansible.builtin.command"] as { argv: string[] } | undefined)?.argv[2] ?? "";
    // On a host the script runs against dist/; here against the source, through tsx.
    const ask = (name: string, probed: string, overlay: string) => {
      const file = `${ROOT}/${name}.yaml`;
      mkdirSync(ROOT, { recursive: true });
      writeFileSync(file, overlay);
      return spawnSync("npx", ["tsx", "-e", script.replaceAll("./dist/", "./src/")], { encoding: "utf8", env: { ...process.env, CAPITOLINE_OVERLAY: file, PROBED: probed } });
    };
    const MOVED = "providers:\n  antigravity:\n    models:\n      antigravity-gemini-flash: { cli_model: gemini-moved, effort_suffix: true }\n";

    it("is the id this host gives the model /health says was probed, at the lowest effort", () => {
      expect(script).toContain("./dist/config.js");
      const moved = ask("model-moved", "antigravity-gemini-flash", MOVED);
      expect(moved.status, moved.stderr).toBe(0);
      expect(moved.stdout.trim()).toBe("gemini-moved-low");
      // The probe's model and not `health_model`: the two part once the catalog retires the second.
      const fallback = ask("model-fallback", "antigravity-gemini-flash-high", MOVED);
      expect(fallback.stdout.trim()).toBe("gemini-3.8-flash-high");
      // Nor need it be a model the configuration declares: the probe can land on one the listing added.
      expect(ask("model-discovered", "antigravity-gemini-9-pro", MOVED).stdout.trim()).toBe("gemini-9-pro");
      // Pinned as text, like the health expression above.
      expect((lookup?.environment as { PROBED: string }).PROBED).toBe("{{ ((health.json.providers | selectattr('id', 'equalto', 'antigravity') | first).catalog | default({}, true)).healthModel | default('', true) }}");
      // Empty where the host keeps no catalog: nothing is retired there, and the probe's model is `health_model`.
      expect(ask("model-no-catalog", "", MOVED).stdout.trim()).toBe("gemini-moved-low");
    }, 30_000);

    it.each([
      ["that does not serve Antigravity", "antigravity-gemini-flash", "serve:\n  providers: [claude]\n  councils: []\n", /antigravity is not served/],
      ["whose /health names a model the host does not have", "None", MOVED, /antigravity has no model "None"/],
      ["whose /health names the prefix alone", "antigravity-", MOVED, /antigravity has no model "antigravity-"/],
    ])("is refused, not left empty, on a host %s", (name, probed, overlay, why) => {
      const refused = ask(name.replaceAll(" ", "-").replaceAll("/", ""), probed, overlay);
      expect(refused.status).toBe(1);
      expect(refused.stdout.trim()).toBe("");
      expect(refused.stderr).toMatch(why);
      expect(lookup?.failed_when).toContain("(agy_model.stdout | trim | length) == 0");
    }, 30_000);

    // The script exits 1 on a host without Antigravity, so the condition is what lets such a host through.
    it("is asked only where Antigravity is served, as the two calls are", () => {
      const antigravity = tasks.filter((t) => /antigravity/i.test(JSON.stringify(t["ansible.builtin.command"] ?? "")));
      expect(antigravity).toHaveLength(3);
      expect(antigravity.map((t) => t.when)).toEqual(Array(3).fill("'antigravity' in capitoline_providers"));
    });
  });
});
