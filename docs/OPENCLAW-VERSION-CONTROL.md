# OpenClaw Version Control

The OpenClaw version is pinned in the `Dockerfile` (`npm install -g ... openclaw@<version>`).
OpenClaw's self-updater is turned off: a container that updated itself would lose
the update on the next redeploy.

## Bumping the version

1. Change the version in the `Dockerfile`. Check `npm view openclaw engines` in
   case the base image needs a newer Node.
2. Build and run the image against a copy of real state, not only a fresh volume.
   Most upgrade problems are in migrating existing config.
3. Redeploy. On first boot the wrapper runs `openclaw doctor --fix` once for the
   new version, then starts the gateway.

## Upgrading very old state

OpenClaw refuses to migrate state written before July 2026 directly. When the
wrapper finds state older than `BRIDGE_VERSION` in `src/upgrade.js`, it:

1. Backs up the state directory to `/data/openclaw-backups/`.
2. Installs OpenClaw 2026.9.5 temporarily and runs its doctor.
3. Runs the current version's doctor, checks the config is valid, and starts the
   gateway.

This happens once and takes a few minutes. The volume needs about 1 GB free for
the plugin packages. Progress is in the deploy logs under `[upgrade]`.

If a step fails, the gateway stays down, `/setup/healthz` reports
`"upgradeError": true`, and the logs say why. Redeploy to retry.

## Rolling back

Migrated state does not work with the old version. To go back, stop the service,
restore the backup, and redeploy the old commit:

```bash
mv /data/.openclaw /data/.openclaw.failed
tar -xzf /data/openclaw-backups/pre-2026.9.5-<timestamp>.tar.gz -C /data
```
