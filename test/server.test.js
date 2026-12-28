import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const TOKEN = "gateway-admin-token";
const PASSWORD = { authorization: `Basic ${btoa("x:pw")}` };
const WRONG_PASSWORD = { authorization: `Basic ${btoa("x:nope")}` };
const FROM_OTHER_SITE = {
  origin: "https://evil.example",
  "sec-fetch-site": "cross-site",
};

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function until(check, what) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function startWrapper(t, env = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-test-"));
  const configFile = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(
    configFile,
    JSON.stringify({ meta: { lastTouchedVersion: "2026.12.21" } }),
  );
  const port = await freePort();
  const proc = spawn(process.execPath, ["src/server.js"], {
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      INTERNAL_GATEWAY_PORT: String(await freePort()),
      SETUP_PASSWORD: "pw",
      ENABLE_WEB_TUI: "true",
      OPENCLAW_GATEWAY_TOKEN: TOKEN,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_ENTRY: path.resolve("test/fixtures/fake-openclaw.js"),
      ...env,
    },
  });
  t.after(async () => {
    proc.kill("SIGTERM");
    if (proc.exitCode === null) await new Promise((r) => proc.once("exit", r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const url = `http://127.0.0.1:${port}`;
  const health = () =>
    fetch(`${url}/healthz`).then((r) => r.json(), () => ({}));
  await until(async () => (await health()).gateway === "ready", "the gateway");
  return {
    url,
    configFile,
    health,
    get: (route, headers = {}) =>
      fetch(url + route, { headers, redirect: "manual" }),
    // First line of the reply to a WebSocket handshake.
    handshake: (route, headers) =>
      new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          const lines = Object.entries({
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            ...headers,
          }).map(([k, v]) => `${k}: ${v}\r\n`);
          socket.write(`GET ${route} HTTP/1.1\r\n${lines.join("")}\r\n`);
        });
        socket.once("data", (d) => {
          socket.destroy();
          resolve(d.toString().split("\r\n")[0]);
        });
        socket.on("close", () => resolve(""));
        socket.on("error", reject);
      }),
  };
}

test("the gateway token only goes to callers who know the password", async (t) => {
  const { get, url } = await startWrapper(t);

  const anonymous = await get("/openclaw");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("location"), null);

  const owner = await get("/openclaw", PASSWORD);
  assert.equal(owner.headers.get("location"), `/#token=${TOKEN}`);
  assert.equal(owner.headers.get("x-frame-options"), "DENY");

  const seenByGateway = async (headers) =>
    (await (await get("/anything", headers)).json()).authorization;
  assert.equal(await seenByGateway({}), undefined);
  assert.equal(await seenByGateway({ authorization: "Bearer own" }), "Bearer own");
  assert.equal(await seenByGateway(PASSWORD), `Bearer ${TOKEN}`);
  assert.notEqual(
    await seenByGateway({ ...PASSWORD, ...FROM_OTHER_SITE }),
    `Bearer ${TOKEN}`,
  );

  const posted = await fetch(`${url}/hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"a":1}',
  });
  assert.equal((await posted.json()).body, '{"a":1}');
});

test("other websites cannot use the owner's saved login", async (t) => {
  const { url, configFile, handshake } = await startWrapper(t);

  for (const headers of [
    FROM_OTHER_SITE,
    { origin: "https://evil.example" },
    { origin: "null" },
  ]) {
    const reset = await fetch(`${url}/setup/api/reset`, {
      method: "POST",
      headers: { ...PASSWORD, ...headers },
    });
    assert.equal(reset.status, 403);
  }
  assert.ok(fs.existsSync(configFile));

  const host = "bot.example";
  assert.match(
    await handshake("/tui/ws", {
      Host: host, ...PASSWORD, Origin: "https://evil.example",
    }),
    /403/,
  );
  assert.match(
    await handshake("/tui/ws", { Host: host, Origin: `https://${host}` }),
    /401/,
  );
  assert.match(
    await handshake("/tui/ws", {
      Host: host, ...PASSWORD, Origin: `https://${host}`,
    }),
    /101/,
  );
});

test("a malformed Host header does not take the wrapper down", async (t) => {
  const { handshake, health } = await startWrapper(t);
  await handshake("/", { Host: "a b:c" });
  assert.equal((await health()).gateway, "ready");
});

test("wrong passwords only lock out the visitor who sent them", async (t) => {
  const { get } = await startWrapper(t, { RAILWAY_ENVIRONMENT_ID: "test" });
  const stranger = { "x-real-ip": "203.0.113.9" };
  const owner = { "x-real-ip": "198.51.100.7" };

  // Loading a page without a password is not a guess.
  for (let i = 0; i < 15; i++) {
    assert.equal((await get("/setup", stranger)).status, 401);
  }
  // Guesses count wherever they are made.
  for (let i = 0; i < 10; i++) {
    await get(i % 2 ? "/setup" : "/anything", { ...stranger, ...WRONG_PASSWORD });
  }
  assert.equal((await get("/setup", { ...stranger, ...PASSWORD })).status, 429);
  assert.equal((await get("/x", { ...stranger, ...PASSWORD })).status, 429);
  assert.equal((await get("/setup", { ...owner, ...PASSWORD })).status, 200);
});

test("a gateway that dies while starting is restarted without a visitor", async (t) => {
  // startWrapper only polls /healthz, which never starts the gateway itself.
  const { get } = await startWrapper(t, { FAKE_CRASHES: "2" });
  const { lines } = await (await get("/setup/api/logs", PASSWORD)).json();
  assert.ok(lines.includes("fake gateway start 3"), "gateway output is logged");
});

test("setup pages load their scripts from the wrapper", async (t) => {
  const { get } = await startWrapper(t);
  for (const page of ["/setup", "/logs", "/tui"]) {
    const html = await (await get(page, PASSWORD)).text();
    const assets = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(assets.length > 0);
    for (const src of assets) {
      assert.ok(src.startsWith("/"), `${page} loads ${src}`);
      assert.equal((await get(src)).status, 200, src);
    }
  }
});

test("an export downloads as a zip and leaves no copy behind", async (t) => {
  const { get } = await startWrapper(t);
  const res = await get("/setup/api/export", PASSWORD);
  assert.equal(res.status, 200);
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(body.subarray(0, 2).toString(), "PK");
  const name = /filename="?([^"]+)"?/.exec(res.headers.get("content-disposition"))[1];
  await until(() => !fs.existsSync(path.join(os.tmpdir(), name)), "cleanup");
});
