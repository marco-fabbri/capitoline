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

describe("what deploy/ansible/verify.yml rests on for Claude", () => {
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

  // The expression is pinned as text: nothing in the test job evaluates
  // Jinja, and CI's Ansible job only parses the playbook.
  it("is what the playbook asks of every provider, and its only call to Claude", () => {
    type Task = { name?: string; block?: Task[]; always?: Task[]; until?: string } & Record<string, unknown>;
    const [play] = parse(readFileSync("deploy/ansible/verify.yml", "utf8")) as [{ tasks: Task[] }];
    const tasks = play.tasks.flatMap((t) => [t, ...(t.block ?? []), ...(t.always ?? [])]);
    const health = tasks.filter((t) => (t["ansible.builtin.uri"] as { url?: string } | undefined)?.url === "http://127.0.0.1:8080/health");
    expect(health).toHaveLength(1);
    expect(health[0].until).toContain("selectattr('health.ok', 'equalto', true) | list | length");
    expect(health[0].until).toContain("== (health.json.providers | length)");
    // Whatever the spelling of the binary: no command of the playbook names Claude.
    const commands = tasks.map((t) => JSON.stringify(t["ansible.builtin.command"] ?? t["ansible.builtin.shell"] ?? "")).filter((c) => c !== '""');
    expect(commands.length).toBeGreaterThan(4);
    expect(commands.filter((c) => /claude/i.test(c))).toEqual([]);
  });
});
