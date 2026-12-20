import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LndBackend } from "../backends/lnd.js";
import { walletId, type Settings } from "../config.js";
import { Ledger } from "../ledger.js";
import { SpendingGuard } from "../safety.js";
import { FakeLnd, LIMITS, connectTools } from "./helpers.js";

/** A ledger file that goes away with the test. */
function tempLedger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "btc-mcp-"));
  const path = join(dir, "sub", "spending.db");
  const open: Ledger[] = [];
  t.after(() => {
    open.forEach((l) => l.close()); // Windows can't delete open files
    rmSync(dir, { recursive: true });
  });
  return {
    path,
    open: (wallet?: string): Ledger => {
      const ledger = new Ledger(path, wallet);
      open.push(ledger);
      return ledger;
    },
  };
}

/** Make every recorded payment look `ms` older. */
function age(path: string, ms: number): void {
  const { DatabaseSync } = createRequire(import.meta.url)(
    "node:sqlite",
  ) as typeof import("node:sqlite");
  const db = new DatabaseSync(path);
  db.prepare("UPDATE payments SET created_at = created_at - ?").run(ms);
  db.close();
}

test("the budget survives a restart", (t) => {
  const { path, open } = tempLedger(t);
  const first = open();
  const guard = new SpendingGuard(1000, 1500, first);
  guard.reserve(1000, 10).commit(1003);
  guard.reserve(400, 5); // interrupted: neither committed nor released
  first.close();

  const restarted = new SpendingGuard(1000, 1500, open());
  assert.equal(restarted.spentLast24h(), 1003 + 405);
  assert.equal(restarted.pendingSats(), 400);
  assert.throws(() => restarted.reserve(100), /24h budget/);

  age(path, 24 * 60 * 60 * 1000);
  assert.equal(restarted.spentLast24h(), 0);
  assert.doesNotThrow(() => restarted.reserve(1000));
});

test("servers running side by side share one budget", async (t) => {
  const { path, open } = tempLedger(t);
  const module = (file: string): string =>
    JSON.stringify(new URL(`../${file}`, import.meta.url).href);
  const code = `
    import { Ledger } from ${module("ledger.js")};
    import { SpendingGuard } from ${module("safety.js")};
    const guard = new SpendingGuard(100, 1000, new Ledger(${JSON.stringify(path)}));
    let ok = 0;
    for (let i = 0; i < 20; i++) {
      try { guard.reserve(10).commit(10); ok++; }
      catch (e) { if (!/24h budget/.test(e.message)) throw e; }
    }
    console.log(ok);
  `;
  const results = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code]);
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      const [exit] = (await once(child, "close")) as [number];
      assert.equal(exit, 0, err);
      return Number(out);
    }),
  );
  // 160 attempts of 10 sats, room for exactly 100
  assert.equal(results.reduce((a, b) => a + b), 100);
  assert.equal(open().total(), 1000);
});

test("each wallet has its own budget", (t) => {
  const { open } = tempLedger(t);
  new SpendingGuard(1000, 1000, open("a")).record(1000);
  assert.equal(new SpendingGuard(1000, 1000, open("b")).spentLast24h(), 0);

  const id = (s: Partial<Settings>) => walletId({ ...LIMITS, ...s });
  const nwc = (key: string, secret: string, relay: string) =>
    id({
      backend: "nwc",
      nwcConnectionString: `nostr+walletconnect://${key}?relay=${relay}&secret=${secret}`,
    });
  assert.equal(nwc("aa", "s1", "wss://r1"), nwc("aa", "s1", "wss://r2"));
  assert.notEqual(nwc("aa", "s1", "wss://r1"), nwc("aa", "s2", "wss://r1"));
  assert.doesNotMatch(nwc("aa", "topsecret", "wss://r1"), /secret/);
  assert.notEqual(id({ lndRestUrl: "https://a" }), id({ lndRestUrl: "https://b" }));
  assert.equal(id({ lndRestUrl: "https://a/" }), id({ lndRestUrl: "https://a" }));
});

test("nothing is paid if the ledger is damaged", async (t) => {
  const lnd = await new FakeLnd().start();
  t.after(() => lnd.close());
  const { path, open } = tempLedger(t);
  mkdirSync(dirname(path));
  writeFileSync(path, "this is not a database, but it is long enough".repeat(99));
  const tools = await connectTools(
    new LndBackend({ restUrl: lnd.url, macaroonHex: "00" }),
    {},
    { ledger: open() },
  );
  const r = await tools.call("pay_invoice", {
    bolt11: lnd.invoice(1_000_000).bolt11,
  });
  assert.match(r.text, /spending ledger .* cannot be used .*Payments are blocked/);
  assert.equal(lnd.attempts.length, 0);

  const balance = await tools.call("get_balance");
  assert.equal(balance.data.balanceSats, 1_000_000);
  assert.match(balance.data.warning, /Payments are blocked/);
});

test("a ledger problem after paying does not hide the payment", (t) => {
  const ledger = new Ledger();
  const guard = new SpendingGuard(1000, 1000, ledger);
  const log = t.mock.method(console, "error", () => undefined);
  const reservation = guard.reserve(100);
  t.mock.method(ledger, "markSpent", () => {
    throw new Error("disk full");
  });
  assert.doesNotThrow(() => reservation.commit(100));
  assert.equal(log.mock.callCount(), 1);
  assert.equal(guard.spentLast24h(), 100);
});

test("reconcile frees failed payments and counts settled ones once", async () => {
  const guard = new SpendingGuard(1000, 10_000);
  for (const hash of ["failed", "settled", "settled", "pending", "unheard-of"]) {
    guard.reserve(100, 10, hash);
  }
  guard.reserve(100, 10); // no hash: nothing to ask about
  await guard.reconcile(async (hashes) => {
    assert.deepEqual(hashes, ["failed", "settled", "pending", "unheard-of"]);
    return new Map([
      ["failed", { state: "failed", feeSats: 0 }],
      ["settled", { state: "settled", feeSats: 2 }],
      ["pending", { state: "pending", feeSats: 0 }],
    ]);
  }, 0);
  // settled 102 + pending 110 + unheard-of 110 + no hash 110
  assert.equal(guard.spentLast24h(), 432);
  assert.equal(guard.pendingSats(), 300);
});

test("reconcile leaves running payments alone and survives errors", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const guard = new SpendingGuard(1000, 10_000);
  guard.reserve(100, 10, "just started");
  await guard.reconcile(() => assert.fail("must not ask about it yet"));
  await guard.reconcile(() => Promise.reject(new Error("wallet offline")), 0);
  assert.equal(guard.spentLast24h(), 110);
});

test("budget of a failed payment is available again by itself", async (t) => {
  const lnd = await new FakeLnd().start();
  t.after(() => lnd.close());
  const { path, open } = tempLedger(t);
  const ledger = open();
  const tools = await connectTools(
    new LndBackend({ restUrl: lnd.url, macaroonHex: "00" }),
    {},
    { ledger },
  );
  const pay = (inv = lnd.invoice(4_000_000)) =>
    tools.call("pay_invoice", { bolt11: inv.bolt11 });

  lnd.mode = "in-flight";
  const stuck = lnd.invoice(4_000_000);
  assert.match((await pay(stuck)).text, /UNKNOWN/);
  lnd.mode = "succeed";
  lnd.history.set(stuck.hash, "IN_FLIGHT");
  age(path, 4 * 60 * 1000);
  assert.match((await pay()).text, /24h budget/); // still in flight

  lnd.history.set(stuck.hash, "FAILED");
  // a new server process, so that the pause between checks doesn't apply
  const again = await connectTools(
    new LndBackend({ restUrl: lnd.url, macaroonHex: "00" }),
    {},
    { ledger },
  );
  const r = await again.call("pay_invoice", {
    bolt11: lnd.invoice(4_000_000).bolt11,
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(await again.spent(), 4_000);
});
