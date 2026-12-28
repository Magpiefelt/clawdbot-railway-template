// Stands in for the OpenClaw CLI. `gateway run` serves an echo server, after
// exiting early as many times as FAKE_CRASHES asks. Other commands succeed.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] === "gateway" && args[1] === "run") {
  const countFile = path.join(process.env.OPENCLAW_STATE_DIR, "starts");
  const starts = fs.existsSync(countFile)
    ? Number(fs.readFileSync(countFile, "utf8")) + 1
    : 1;
  fs.writeFileSync(countFile, String(starts));
  console.log(`fake gateway start ${starts}`);
  if (starts <= Number(process.env.FAKE_CRASHES ?? 0)) process.exit(1);

  const port = Number(args[args.indexOf("--port") + 1]);
  http
    .createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.end(JSON.stringify({ authorization: req.headers.authorization, body }));
      });
    })
    .listen(port, "127.0.0.1");
} else {
  console.log("{}");
}
