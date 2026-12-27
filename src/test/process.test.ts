import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { listen } from "./helpers.js";

const dist = (file: string): string =>
  fileURLToPath(new URL(`../${file}`, import.meta.url));

/** Run a module snippet in its own process. */
async function run(code: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code]);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const [exit] = (await once(child, "close")) as [number];
  return { stdout, stderr, exit };
}

test("library logging never reaches stdout", async () => {
  const r = await run(`
    import { keepStdoutClean } from ${JSON.stringify(pathToFileURL(dist("lifecycle.js")).href)};
    keepStdoutClean();
    console.debug("NOTICE"); console.log("log"); console.info("info");
  `);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "NOTICE\nlog\ninfo\n");
});

test("a missing browser opener does not crash the setup GUI", async () => {
  const r = await run(`
    import { openBrowser } from ${JSON.stringify(pathToFileURL(dist("setup/browser.js")).href)};
    openBrowser("http://127.0.0.1:1", { bin: "no-such-opener", args: [] });
    setTimeout(() => console.log("still alive"), 200);
  `);
  assert.equal(r.exit, 0, r.stderr);
  assert.match(r.stdout, /visit http:\/\/127\.0\.0\.1:1 yourself/);
  assert.match(r.stdout, /still alive/);
});

test("the address is shown if the opener finds no browser", async () => {
  const r = await run(`
    import { openBrowser } from ${JSON.stringify(pathToFileURL(dist("setup/browser.js")).href)};
    openBrowser("http://127.0.0.1:1", { bin: process.execPath, args: ["-e", "process.exit(3)"] });
    setTimeout(() => undefined, 1000);
  `);
  assert.match(r.stdout, /visit http:\/\/127\.0\.0\.1:1 yourself/);
});

test("answers pending calls, then exits when the client closes stdin", async (t) => {
  const lnd = await listen((_req, res) => {
    setTimeout(() => res.end('{"local_balance":{"sat":"42"}}'), 500);
  });
  t.after(lnd.close);
  const dir = mkdtempSync(join(tmpdir(), "btc-mcp-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const child = spawn(process.execPath, [dist("index.js")], {
    env: {
      ...process.env,
      LN_BACKEND: "lnd",
      LND_REST_URL: lnd.url,
      LND_MACAROON_HEX: "00",
      BTC_MCP_DATA_DIR: dir,
    },
  });
  t.after(() => child.kill("SIGKILL"));
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = once(child, "close");
  for (const msg of [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name: "get_balance", arguments: {} } },
  ]) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  }
  child.stdin.end();

  const [code] = (await exited) as [number];
  assert.equal(code, 0);
  assert.match(out, /balanceSats\\": 42/);
  assert.match(err, /client disconnected/);
});
