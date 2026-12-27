import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { dataDir, expandHome, parseEnv, withDotEnv } from "../env.js";
import { renderEnv, sanitizeSettings } from "../setup/settings.js";

test("parses key=value pairs", () => {
  const parsed = parseEnv("A=1\nB=hello world\n");
  assert.deepEqual(parsed, { A: "1", B: "hello world" });
});

test("ignores comments and blank lines", () => {
  const parsed = parseEnv("# comment\n\nA=1\n  # indented comment\n");
  assert.deepEqual(parsed, { A: "1" });
});

test("strips surrounding quotes", () => {
  const parsed = parseEnv(`A="quoted"\nB='single'\n`);
  assert.deepEqual(parsed, { A: "quoted", B: "single" });
});

test("keeps = characters inside values", () => {
  const parsed = parseEnv("URL=nostr+walletconnect://abc?relay=wss://r.io&secret=s\n");
  assert.equal(parsed.URL, "nostr+walletconnect://abc?relay=wss://r.io&secret=s");
});

test("handles CRLF line endings (Windows)", () => {
  const parsed = parseEnv("A=1\r\nB=2\r\n");
  assert.deepEqual(parsed, { A: "1", B: "2" });
});

test("~ is the home directory, as in a shell", () => {
  assert.equal(dataDir({ BTC_MCP_DATA_DIR: "~/btc" }), join(homedir(), "btc"));
  assert.equal(dataDir({}), join(homedir(), ".btc-mcp-srv"));
  assert.equal(expandHome("/data/~x"), "/data/~x");
  assert.equal(expandHome("~x/data"), "~x/data");
});

test("the setup GUI sees what it has just saved", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "btc-mcp-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, ".env");
  const save = (raw: object) =>
    writeFileSync(file, renderEnv(sanitizeSettings(raw)));
  const load = () => loadConfig(withDotEnv({}, file));

  save({ backend: "lnd", maxSendSats: 10_000 });
  assert.equal(load().maxSendSats, 10_000);
  save({ ...load(), maxSendSats: 500 });
  assert.equal(load().maxSendSats, 500);
  assert.equal(process.env.MAX_SEND_SATS, undefined);
});

test("settings survive a round trip through the setup GUI", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "btc-mcp-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, ".env");
  writeFileSync(
    file,
    "LN_BACKEND=lnd\nLND_REST_URL=https://127.0.0.1:8080\n" +
      "LND_MACAROON_PATH=/home/me/agent.macaroon\n",
  );
  const before = loadConfig(withDotEnv({}, file));
  assert.equal(before.lndMacaroonPath, "/home/me/agent.macaroon");
  writeFileSync(file, renderEnv(sanitizeSettings(before)));
  assert.deepEqual(loadConfig(withDotEnv({}, file)), before);
});

test("approval threshold and recipients survive the setup GUI", () => {
  const env = parseEnv(
    "LN_BACKEND=nwc\nCONFIRM_ABOVE_SATS=0\n" +
      "ALLOWED_RECIPIENTS=bob@example.com, @example.org\n",
  );
  const before = loadConfig(env);
  assert.equal(before.confirmAboveSats, 0); // 0 = always ask, not "off"
  assert.deepEqual(before.allowedRecipients, ["bob@example.com", "@example.org"]);
  const after = loadConfig(parseEnv(renderEnv(sanitizeSettings(before))));
  assert.deepEqual(after, before);

  const off = loadConfig(parseEnv(renderEnv(sanitizeSettings({}))));
  assert.equal(off.confirmAboveSats, undefined);
  assert.deepEqual(off.allowedRecipients, []);

  assert.throws(() => sanitizeSettings({ confirmAboveSats: "-1" }));
  assert.throws(() => sanitizeSettings({ confirmAboveSats: "1k" }));
  assert.throws(() => sanitizeSettings({ allowedRecipients: "bob" }));
});

test("the setup GUI keeps variables it does not know", () => {
  const text = renderEnv(
    sanitizeSettings({}),
    "BTC_MCP_DATA_DIR=/data\nMAX_SEND_SATS=1\n",
  );
  assert.equal(parseEnv(text).BTC_MCP_DATA_DIR, "/data");
  assert.equal(parseEnv(text).MAX_SEND_SATS, "10000");
});

test("variables that are already set win over the file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "btc-mcp-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, ".env");
  writeFileSync(file, "MAX_SEND_SATS=1\nDAILY_BUDGET_SATS=2\n");
  const cfg = loadConfig(withDotEnv({ MAX_SEND_SATS: "7" }, file));
  assert.equal(cfg.maxSendSats, 7);
  assert.equal(cfg.dailyBudgetSats, 2);
});
