import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { needsBridge, normalizeConfig, prepareState } from "../src/upgrade.js";

const silentLog = { info() {}, warn() {}, error() {} };

function makeState(t, cfg) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, ".openclaw");
  fs.mkdirSync(stateDir);
  const configFile = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(path.join(workspaceDir, ".openclaw"), { recursive: true });
  return { stateDir, workspaceDir, configFile };
}

// Stands in for the installed OpenClaw CLI and records the commands it gets.
function fakeClaw({ configValid = true } = {}) {
  const commands = [];
  const runClaw = async (args) => {
    commands.push(args[0]);
    const code = args[0] === "config" && !configValid ? 1 : 0;
    return { code, output: "", stdout: "OpenClaw 2026.12.21\n" };
  };
  return { commands, runClaw };
}

test("needsBridge compares versions numerically", () => {
  const at = (v) => ({ meta: { lastTouchedVersion: v } });
  assert.equal(needsBridge(at("2026.3.13"), "/nope"), true);
  assert.equal(needsBridge(at("2026.9.4"), "/nope"), true);
  assert.equal(needsBridge(at("2026.9.5"), "/nope"), false);
  assert.equal(needsBridge(at("2026.12.21"), "/nope"), false);
  assert.equal(needsBridge(at("2026.12.24-beta.1"), "/nope"), false);
  assert.equal(needsBridge({}, "/nope"), true);
});

test("normalizeConfig repairs what older boot scripts wrote", () => {
  const cfg = {
    plugins: {
      allow: ["acpx"],
      load: { paths: ["/openclaw/extensions/acpx", "/gone", "/real"] },
      entries: { acpx: { enabled: true, config: { permissionMode: "auto-approve", command: "acpx" } } },
    },
  };
  const pathExists = (p) => p !== "/gone";
  assert.equal(normalizeConfig(cfg, { pathExists }).length, 4);
  assert.equal(cfg.plugins.allow, undefined);
  assert.deepEqual(cfg.plugins.load.paths, ["/real"]);
  assert.deepEqual(cfg.plugins.entries.acpx.config, { permissionMode: "approve-all" });
  assert.deepEqual(normalizeConfig(cfg, { pathExists }), [], "second pass is a no-op");
});

test("normalizeConfig keeps a valid acpx permission mode", () => {
  const cfg = {
    plugins: { entries: { acpx: { enabled: true, config: { permissionMode: "deny-all" } } } },
  };
  assert.deepEqual(normalizeConfig(cfg), []);
  assert.equal(cfg.plugins.entries.acpx.config.permissionMode, "deny-all");
});

test("prepareState bridges old state after backing it up", async (t) => {
  const s = makeState(t, { meta: { lastTouchedVersion: "2026.3.13" } });
  const claw = fakeClaw();
  const calls = [];
  await prepareState({
    ...s,
    nodeBin: "node",
    log: silentLog,
    runCmd: async (cmd, args) => {
      calls.push(cmd);
      if (cmd === "node") {
        assert.ok(args.includes("doctor"));
        fs.writeFileSync(
          s.configFile,
          JSON.stringify({ meta: { lastTouchedVersion: "2026.9.5" } }),
        );
      }
      return { code: 0, output: "" };
    },
    runClaw: claw.runClaw,
  });
  assert.deepEqual(calls, ["tar", "npm", "node"]);
  assert.ok(claw.commands.includes("doctor"));
});

test("the bridge sees only OpenClaw's workspace-state fields", async (t) => {
  const s = makeState(t, { meta: { lastTouchedVersion: "2026.3.13" } });
  const file = path.join(s.workspaceDir, ".openclaw", "workspace-state.json");
  const original = JSON.stringify({
    version: 2,
    bootstrapSeededAt: "2026-03-23T22:44:13.874Z",
    lastCronDriftCount: 18,
  });
  fs.writeFileSync(file, original);
  let seen;
  await prepareState({
    ...s,
    nodeBin: "node",
    log: silentLog,
    runCmd: async (cmd) => {
      if (cmd === "node") {
        seen = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.rmSync(file);
        fs.writeFileSync(
          s.configFile,
          JSON.stringify({ meta: { lastTouchedVersion: "2026.9.5" } }),
        );
      }
      return { code: 0, output: "" };
    },
    runClaw: fakeClaw().runClaw,
  });
  assert.deepEqual(seen, {
    version: 1,
    bootstrapSeededAt: "2026-03-23T22:44:13.874Z",
  });
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("prepareState stops before touching state when the backup fails", async (t) => {
  const s = makeState(t, { meta: { lastTouchedVersion: "2026.3.13" } });
  const calls = [];
  const run = prepareState({
    ...s,
    nodeBin: "node",
    log: silentLog,
    runCmd: async (cmd) => {
      calls.push(cmd);
      return { code: 1, output: "disk full" };
    },
    runClaw: async () => assert.fail("current doctor must not run"),
  });
  await assert.rejects(run, /disk full/);
  assert.deepEqual(calls, ["tar"]);
});

test("prepareState runs doctor once per OpenClaw version", async (t) => {
  const s = makeState(t, { meta: { lastTouchedVersion: "2026.12.21" } });
  const options = {
    ...s,
    nodeBin: "node",
    log: silentLog,
    runCmd: async () => assert.fail("no bridge expected"),
  };
  const first = fakeClaw();
  await prepareState({ ...options, runClaw: first.runClaw });
  assert.ok(first.commands.includes("doctor"));

  const second = fakeClaw();
  await prepareState({ ...options, runClaw: second.runClaw });
  assert.ok(!second.commands.includes("doctor"));
});

test("prepareState rejects config OpenClaw will not load", async (t) => {
  const s = makeState(t, { meta: { lastTouchedVersion: "2026.12.21" } });
  const run = prepareState({
    ...s,
    nodeBin: "node",
    log: silentLog,
    runCmd: async () => assert.fail("no bridge expected"),
    runClaw: fakeClaw({ configValid: false }).runClaw,
  });
  await assert.rejects(run, /OpenClaw rejects/);
});

test("normalizeConfig drops heartbeat only once state is migrated", () => {
  const make = () => ({ agents: { defaults: { heartbeat: { every: "90m" } } } });
  const fresh = make();
  normalizeConfig(fresh);
  assert.ok(fresh.agents.defaults.heartbeat);
  const migrated = make();
  normalizeConfig(migrated, { migrated: true });
  assert.equal(migrated.agents.defaults.heartbeat, undefined);
});

test("undoes what the workspace scripts re-add on every boot", () => {
  const boot = () => ({
    agents: { defaults: { heartbeat: { lightContext: true } } },
    tools: { exec: { mode: "full", ask: "off" }, web: { search: { provider: "gemini" } } },
  });

  const migrated = boot();
  normalizeConfig(migrated, { migrated: true });
  assert.equal(migrated.agents.defaults.heartbeat, undefined);
  assert.deepEqual(migrated.tools.exec, { mode: "full" });
  assert.deepEqual(migrated.plugins.entries.google, { enabled: true });

  // The first migration still needs the originals to convert them.
  const old = boot();
  normalizeConfig(old);
  assert.ok(old.agents.defaults.heartbeat);
  assert.equal(old.tools.exec.ask, "off");
});

test("commands run in the container unless a sandbox is configured", () => {
  const hostAfter = (agents) => {
    const cfg = { agents, tools: { exec: { host: "sandbox" } } };
    normalizeConfig(cfg);
    return cfg.tools.exec.host;
  };
  assert.equal(hostAfter(undefined), "auto");
  assert.equal(hostAfter({ defaults: { sandbox: { mode: "off" } } }), "auto");
  assert.equal(hostAfter({ defaults: { sandbox: { mode: "all" } } }), "sandbox");
  assert.equal(hostAfter({ entries: { main: { sandbox: { mode: "all" } } } }), "sandbox");
  assert.equal(hostAfter({ list: [{ sandbox: { mode: "non-main" } }] }), "sandbox");

  const node = { tools: { exec: { host: "node" } } };
  normalizeConfig(node);
  assert.equal(node.tools.exec.host, "node");
});
