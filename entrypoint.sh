#!/bin/bash
set -e

chown -R openclaw:openclaw /data
chmod 700 /data

if [ ! -d /data/.linuxbrew ]; then
  cp -a /home/linuxbrew/.linuxbrew /data/.linuxbrew
fi

rm -rf /home/linuxbrew/.linuxbrew
ln -sfn /data/.linuxbrew /home/linuxbrew/.linuxbrew

# ── Stale gateway PID lock cleanup ──────────────────────────────
# After a container restart, stale lock files from the previous
# gateway process cause the new gateway to exit immediately with
# code=1, creating a crash loop. Remove them before starting.
echo "[entrypoint] Cleaning stale gateway locks..."
rm -f /tmp/openclaw-*/gateway.*.lock 2>/dev/null || true
rm -f /tmp/openclaw/gateway.*.lock 2>/dev/null || true

# ── Ensure workspace directory exists ──────────────────────────
mkdir -p /data/workspace
chown openclaw:openclaw /data/workspace

# ── Clone/update workspace repo if not present ─────────────────
WORKSPACE_REPO="https://github.com/Magpiefelt/openclaw-workspace.git"
# The repo is private, so both the first clone and later updates need the token.
if [ -n "${GITHUB_TOKEN:-${GH_TOKEN:-}}" ]; then
  gosu openclaw bash -lc 'git config --global credential.helper store; umask 077; printf "https://oauth2:%s@github.com\n" "${GITHUB_TOKEN:-${GH_TOKEN:-}}" > "$HOME/.git-credentials"' || true
fi
export GIT_TERMINAL_PROMPT=0
if [ ! -f /data/workspace/bootstrap.sh ]; then
  echo "[entrypoint] Workspace bootstrap not found. Cloning workspace repo..."
  # Clone into a temp dir and copy files to workspace
  TMPWS=$(gosu openclaw mktemp -d)
  if gosu openclaw git clone --depth 1 "$WORKSPACE_REPO" "$TMPWS"; then
    gosu openclaw cp -a "$TMPWS"/. /data/workspace/
    echo "[entrypoint] Workspace repo cloned to /data/workspace"
  else
    echo "[entrypoint] WARNING: Could not clone the workspace repo. If it is private, set GITHUB_TOKEN."
  fi
  rm -rf "$TMPWS"
elif [ -d /data/workspace/.git ] && [ "${OPENCLAW_WORKSPACE_AUTO_PULL:-1}" != "0" ]; then
  echo "[entrypoint] Workspace git checkout found. Checking for upstream updates..."
  WORKSPACE_BRANCH=$(gosu openclaw git -C /data/workspace symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)
  if [ -z "$WORKSPACE_BRANCH" ]; then
    WORKSPACE_BRANCH=$(gosu openclaw git -C /data/workspace rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)
  fi
  if [ "$WORKSPACE_BRANCH" = "HEAD" ] || [ -z "$WORKSPACE_BRANCH" ]; then
    WORKSPACE_BRANCH=main
  fi
  if gosu openclaw git -C /data/workspace fetch --depth 1 origin "$WORKSPACE_BRANCH"; then
    if [ -z "$(gosu openclaw git -C /data/workspace status --porcelain --untracked-files=no)" ]; then
      gosu openclaw git -C /data/workspace reset --hard "origin/$WORKSPACE_BRANCH" \
        && echo "[entrypoint] Workspace refreshed from origin/$WORKSPACE_BRANCH"
    else
      echo "[entrypoint] WARNING: Workspace has local tracked changes; skipping auto-refresh. Set OPENCLAW_WORKSPACE_AUTO_PULL=0 to silence or resolve the dirty worktree."
    fi
  else
    echo "[entrypoint] WARNING: Workspace fetch failed; continuing with existing /data/workspace"
  fi
fi

# ── Workspace bootstrap hook ────────────────────────────────────
BOOTSTRAP="/data/workspace/bootstrap.sh"
if [ -f "$BOOTSTRAP" ]; then
  echo "[entrypoint] Running workspace bootstrap: $BOOTSTRAP"
  chmod +x "$BOOTSTRAP"
  gosu openclaw bash "$BOOTSTRAP" || echo "[entrypoint] WARNING: bootstrap exited with code $?"
else
  echo "[entrypoint] No workspace bootstrap found at $BOOTSTRAP"
fi

# ── Boot-acpx hook ──────────────────────────────────────────────
BOOT_ACPX="/data/workspace/boot-acpx.sh"
if [ -f "$BOOT_ACPX" ]; then
  echo "[entrypoint] Running boot-acpx: $BOOT_ACPX"
  chmod +x "$BOOT_ACPX"
  gosu openclaw bash "$BOOT_ACPX" || echo "[entrypoint] WARNING: boot-acpx exited with code $?"
else
  echo "[entrypoint] No boot-acpx found at $BOOT_ACPX"
fi

exec gosu openclaw node src/server.js
