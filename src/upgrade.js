import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Current OpenClaw releases refuse to migrate state written before July 2026.
// Upstream's documented path is to run this release's doctor first, then the
// current one: https://docs.openclaw.ai/install/updating#upgrading-very-old-versions
export const BRIDGE_VERSION = "2026.9.5";

// Settings the acpx plugin dropped when it stopped shelling out to a separate
// acpx binary. It rejects its whole config if any are present.
const RETIRED_ACPX_KEYS = [
  "command",
  "expectedVersion",
  "queueOwnerTtlSeconds",
  "strictWindowsCmdWrapper",
];
const ACPX_PERMISSION_MODES = ["approve-all", "approve-reads", "deny-all"];

function compareVersions(a, b) {
  const parse = (v) => String(v).split("-")[0].split(".").map(Number);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function needsBridge(cfg, stateDir) {
  const version = cfg?.meta?.lastTouchedVersion;
  if (version) return compareVersions(version, BRIDGE_VERSION) < 0;
  // No version recorded: releases new enough to skip the bridge keep their
  // shared state in SQLite, so its absence means the state is old.
  return !fs.existsSync(path.join(stateDir, "state", "openclaw.sqlite"));
}

function usesSandbox(cfg) {
  const { defaults, entries = {}, list = [] } = cfg.agents ?? {};
  return [defaults, ...Object.values(entries), ...list].some((agent) => {
    const mode = agent?.sandbox?.mode;
    return mode !== undefined && mode !== "off";
  });
}

// Repairs config that this template and the workspace boot scripts wrote for
// older releases. Mutates cfg and returns a description of each change.
// `migrated` means an earlier boot already brought this state up to date.
export function normalizeConfig(
  cfg,
  { migrated = false, pathExists = fs.existsSync } = {},
) {
  const changes = [];

  // Heartbeats became automations. The first migration converts this block, so
  // on later boots it only reappears because config-patch.sh re-adds it.
  if (migrated && cfg.agents?.defaults?.heartbeat) {
    delete cfg.agents.defaults.heartbeat;
    changes.push("removed retired agents.defaults.heartbeat");
  }

  // config-patch.sh also re-adds exec.ask, which cannot be combined with the
  // exec.mode it was converted to, and drops the plugin Gemini search needs.
  // Left alone, either means a slow doctor run on every boot.
  const exec = cfg.tools?.exec;
  if (migrated && exec?.mode && "ask" in exec) {
    delete exec.ask;
    changes.push("removed retired tools.exec.ask");
  }

  // config-patch.sh also sets exec.host to "sandbox" on every boot. OpenClaw
  // refuses every command then unless a sandbox is configured, and this
  // container has none. The owner chose to let the bot run commands here, so
  // use "auto", which runs them in the container.
  if (exec?.host === "sandbox" && !usesSandbox(cfg)) {
    exec.host = "auto";
    changes.push("set tools.exec.host auto (was sandbox, but none is configured)");
  }

  const plugins = (cfg.plugins ??= {});

  // A non-empty allowlist blocks every plugin not on it. Discord and Slack are
  // plugins now, so the ["acpx"] list written by boot-acpx.sh would disable them.
  if (plugins.allow?.length > 0) {
    changes.push(`removed plugins.allow ${JSON.stringify(plugins.allow)}`);
    delete plugins.allow;
  }

  // OpenClaw rejects the whole config if a load path is missing, and the acpx
  // CLI package is not a plugin: the real one is @openclaw/acpx.
  const loadPaths = plugins.load?.paths;
  if (Array.isArray(loadPaths)) {
    const keep = loadPaths.filter(
      (p) => p !== "/openclaw/extensions/acpx" && pathExists(p),
    );
    if (keep.length !== loadPaths.length) {
      const dropped = loadPaths.filter((p) => !keep.includes(p));
      changes.push(`removed plugins.load.paths ${JSON.stringify(dropped)}`);
      plugins.load.paths = keep;
    }
  }

  const entries = (plugins.entries ??= {});
  if (migrated && cfg.tools?.web?.search?.provider === "gemini" && !entries.google) {
    entries.google = { enabled: true };
    changes.push("enabled plugins.entries.google for web search");
  }

  const acpx = (entries.acpx ??= {});
  if (!acpx.enabled) {
    acpx.enabled = true;
    changes.push("enabled plugins.entries.acpx");
  }
  const acpxConfig = (acpx.config ??= {});
  for (const key of RETIRED_ACPX_KEYS) {
    if (key in acpxConfig) {
      delete acpxConfig[key];
      changes.push(`removed retired acpx setting ${key}`);
    }
  }
  if (!ACPX_PERMISSION_MODES.includes(acpxConfig.permissionMode)) {
    // Earlier versions of this template wrote "auto-approve", which OpenClaw
    // has never accepted and which stops the gateway from starting.
    changes.push(
      `set acpx permissionMode approve-all (was ${acpxConfig.permissionMode ?? "unset"})`,
    );
    acpxConfig.permissionMode = "approve-all";
  }

  return changes;
}

function writeConfig(file, cfg) {
  const tmp = `${file}.wrapper-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function backupState({ stateDir, runCmd, log }) {
  const backupDir = path.join(path.dirname(stateDir), "openclaw-backups");
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(backupDir, `pre-${BRIDGE_VERSION}-${stamp}.tar.gz`);
  fs.closeSync(fs.openSync(file, "w", 0o600));
  const result = await runCmd("tar", [
    "-czf",
    file,
    "--exclude=server.log",
    "-C",
    path.dirname(stateDir),
    path.basename(stateDir),
  ]);
  if (result.code !== 0) {
    fs.rmSync(file, { force: true });
    throw new Error(`could not back up state, not upgrading: ${result.output}`);
  }
  log.info("upgrade", `backed up existing state to ${file}`);
}

// OpenClaw's own fields in this file; the bridge doctor refuses any others.
const WORKSPACE_STATE_FIELDS = [
  "bootstrapSeededAt",
  "setupCompletedAt",
  "onboardingCompletedAt",
];

// Workspace scripts may keep extra fields in .openclaw/workspace-state.json.
// Gives the doctor a copy with only OpenClaw's fields to import, and returns a
// function that puts the original back. Current releases ignore this path.
function hideCustomWorkspaceState(workspaceDir) {
  const file = path.join(workspaceDir, ".openclaw", "workspace-state.json");
  let original;
  let state;
  try {
    original = fs.readFileSync(file);
    state = JSON.parse(original);
  } catch {
    return () => {};
  }
  const isCustom = Object.keys(state).some(
    (key) => key !== "version" && !WORKSPACE_STATE_FIELDS.includes(key),
  );
  if (!isCustom) return () => {};

  const plain = { version: 1 };
  for (const key of WORKSPACE_STATE_FIELDS) {
    if (state[key]) plain[key] = state[key];
  }
  fs.writeFileSync(file, JSON.stringify(plain));
  return () => fs.writeFileSync(file, original);
}

async function runBridge({
  stateDir,
  workspaceDir,
  configFile,
  runCmd,
  nodeBin,
  log,
}) {
  log.info(
    "upgrade",
    `state predates OpenClaw ${BRIDGE_VERSION}; migrating through it first (this takes a few minutes, once)`,
  );
  await backupState({ stateDir, runCmd, log });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-bridge-"));
  try {
    const install = await runCmd("npm", [
      "install",
      "--prefix",
      dir,
      "--no-audit",
      "--no-fund",
      `openclaw@${BRIDGE_VERSION}`,
    ]);
    if (install.code !== 0) {
      throw new Error(
        `could not install openclaw@${BRIDGE_VERSION}: ${install.output}`,
      );
    }

    const entry = path.join(dir, "node_modules", "openclaw", "dist", "entry.js");
    const restoreWorkspaceState = hideCustomWorkspaceState(workspaceDir);
    let doctor;
    try {
      doctor = await runCmd(nodeBin, [
        entry,
        "doctor",
        "--non-interactive",
        "--fix",
      ]);
    } finally {
      restoreWorkspaceState();
    }
    log.info("upgrade", `${BRIDGE_VERSION} doctor exit=${doctor.code}\n${doctor.output}`);

    const migrated = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (doctor.code !== 0 || needsBridge(migrated, stateDir)) {
      throw new Error(
        `the ${BRIDGE_VERSION} migration did not complete (exit=${doctor.code})`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Brings on-disk state up to what the installed OpenClaw accepts. Must finish
// before the gateway starts: OpenClaw needs exclusive ownership to migrate.
export async function prepareState({
  stateDir,
  workspaceDir,
  configFile,
  runCmd,
  runClaw,
  nodeBin,
  log,
}) {
  // Records the OpenClaw version this state was last brought up to date for.
  const markerFile = path.join(stateDir, ".wrapper-prepared-version");
  const marker = fs.existsSync(markerFile)
    ? fs.readFileSync(markerFile, "utf8")
    : null;

  const cfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
  const changes = normalizeConfig(cfg, { migrated: marker !== null });
  if (changes.length > 0) {
    writeConfig(configFile, cfg);
    for (const change of changes) log.info("upgrade", change);
  }

  if (needsBridge(cfg, stateDir)) {
    await runBridge({
      stateDir,
      workspaceDir,
      configFile,
      runCmd,
      nodeBin,
      log,
    });
  }

  const version = (await runClaw(["--version"])).stdout.trim();
  let validation = await runClaw(["config", "validate"]);
  if (marker === version && validation.code === 0) return;

  const doctor = await runClaw(["doctor", "--non-interactive", "--fix"]);
  log.info("upgrade", `doctor --fix exit=${doctor.code}\n${doctor.output}`);

  validation = await runClaw(["config", "validate"]);
  if (validation.code !== 0) {
    throw new Error(`OpenClaw rejects ${configFile}:\n${validation.output}`);
  }
  fs.writeFileSync(markerFile, version);
}
