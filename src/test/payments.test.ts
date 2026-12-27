import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { LndBackend } from "../backends/lnd.js";
import { FakeLnd, connectTools, makeInvoice } from "./helpers.js";

let lnd: FakeLnd;
before(async () => {
  lnd = await new FakeLnd().start();
});
after(() => lnd.close());
beforeEach(() => {
  lnd.mode = "succeed";
  lnd.attempts = [];
});

const backend = (): LndBackend =>
  new LndBackend({ restUrl: lnd.url, macaroonHex: "00", paymentWaitMs: 300 });

for (const mode of ["cut", "in-flight", "hold"] as const) {
  test(`unknown outcome (${mode}) keeps the budget reserved`, async () => {
    const t = await connectTools(backend());
    lnd.mode = mode;
    const first = await t.call("pay_invoice", {
      bolt11: lnd.invoice(4_000_000).bolt11,
    });
    assert.ok(first.isError);
    assert.match(first.text, /outcome of this payment is UNKNOWN/);
    assert.match(first.text, /do NOT pay again/);
    assert.equal(await t.spent(), 4_040);

    // The money may be gone: a second one must not fit in the 5000 budget
    const second = await t.call("pay_invoice", {
      bolt11: lnd.invoice(4_000_000).bolt11,
    });
    assert.match(second.text, /rolling 24h budget/);
    assert.equal(lnd.attempts.length, 1);
  });
}

for (const mode of ["fail", "reject"] as const) {
  test(`definitive failure (${mode}) returns the budget`, async () => {
    const t = await connectTools(backend());
    lnd.mode = mode;
    const r = await t.call("pay_invoice", {
      bolt11: lnd.invoice(4_000_000).bolt11,
    });
    assert.ok(r.isError);
    assert.doesNotMatch(r.text, /UNKNOWN/);
    assert.equal(await t.spent(), 0);
  });
}

test("an unreachable node is a definitive failure", async () => {
  const gone = await new FakeLnd().start();
  gone.close();
  const b = new LndBackend({ restUrl: gone.url, macaroonHex: "00" });
  b.getBalance = async () => ({ balanceSats: 0 });
  const t = await connectTools(b);
  const r = await t.call("pay_invoice", { bolt11: makeInvoice(1_000_000).bolt11 });
  assert.match(r.text, /cannot reach LND.*ECONNREFUSED/);
  assert.doesNotMatch(r.text, /UNKNOWN/);
  assert.equal(await t.spent(), 0);
});

test("sub-satoshi invoices count towards the budget", async () => {
  const t = await connectTools(backend(), { dailyBudgetSats: 10 });
  let paid = 0;
  for (let i = 0; i < 30; i++) {
    const r = await t.call("pay_invoice", { bolt11: lnd.invoice(999).bolt11 });
    if (!r.isError) paid++;
  }
  assert.equal(paid, 9); // 9 spent + 1 + 1 max fee would be 11 > 10
  assert.equal(await t.spent(), 9);
});

test("a payment of exactly MAX_SEND_SATS is allowed, one more is not", async () => {
  const t = await connectTools(backend(), { dailyBudgetSats: 0 });
  const pay = (msat: number) =>
    t.call("pay_invoice", { bolt11: lnd.invoice(msat).bolt11 });
  assert.equal((await pay(10_000_000)).isError, false);
  assert.match((await pay(10_000_001)).text, /per-payment limit of 10000/);
});

test("the budget still includes the maximum routing fee", async () => {
  const t = await connectTools(backend(), { dailyBudgetSats: 1_000 });
  const r = await t.call("pay_invoice", { bolt11: lnd.invoice(1_000_000).bolt11 });
  assert.match(r.text, /1010 sats \(incl\. max fee\)/);
});

test("whitespace around an invoice never reaches the backend", async () => {
  const t = await connectTools(backend());
  const { bolt11 } = lnd.invoice(1_000_000);
  const r = await t.call("pay_invoice", { bolt11: ` ${bolt11}\n` });
  assert.equal(r.isError, false);
  assert.deepEqual(lnd.attempts, [bolt11]);
});

test("pay_lightning_address checks the amount to the millisat", async (t0) => {
  const original = globalThis.fetch;
  t0.after(() => {
    globalThis.fetch = original;
  });
  let msat = 1_000_000;
  globalThis.fetch = (async (u: URL) =>
    Response.json(
      u.pathname.includes("lnurlp")
        ? { tag: "payRequest", callback: "https://pay.example.com/cb" }
        : { pr: lnd.invoice(msat).bolt11 },
    )) as typeof fetch;
  const t = await connectTools(backend());
  const pay = () =>
    t.call("pay_lightning_address", {
      address: "bob@example.com",
      amount_sats: 1000,
    });

  assert.equal((await pay()).data.amountSats, 1000);
  msat = 1_000_999;
  assert.match((await pay()).text, /Refusing to pay.*1000\.999 sats/);
  assert.equal(lnd.attempts.length, 1);

  msat = 1_000_000;
  lnd.mode = "in-flight";
  assert.match((await pay()).text, /do NOT pay again/);
  assert.equal(await t.spent(), 1000 + 1010);
});

test("close() does not wait for an unanswered request", async () => {
  const b = new LndBackend({
    restUrl: lnd.url,
    macaroonHex: "00",
    skipCertVerify: true, // gives the backend its own dispatcher
    paymentWaitMs: 60_000,
  });
  lnd.mode = "hold";
  const pending = b.payInvoice({ bolt11: "x" }).catch(() => "aborted");
  await new Promise((r) => setTimeout(r, 100));
  const start = Date.now();
  await b.close();
  assert.equal(await pending, "aborted");
  assert.ok(Date.now() - start < 1_000);
});

test("the caller can shorten the wait for a payment", async () => {
  const b = new LndBackend({ restUrl: lnd.url, macaroonHex: "00" });
  lnd.mode = "hold";
  const start = Date.now();
  await assert.rejects(
    b.payInvoice({ bolt11: lnd.invoice(1_000).bolt11, waitMs: 100 }),
    /lost track of the payment/,
  );
  assert.ok(Date.now() - start < 2_000);
});

test("LND payments in flight are listed as pending", async (t0) => {
  const { listen } = await import("./helpers.js");
  const urls: string[] = [];
  const api = await listen((req, res) => {
    urls.push(req.url ?? "");
    const pay = (status: string, creation_date: string) => ({
      payment_hash: status,
      status,
      value_sat: "1",
      fee_sat: "0",
      creation_date,
    });
    res.end(
      JSON.stringify(
        req.url?.startsWith("/v1/payments")
          ? {
              payments: [
                pay("FAILED", "1"),
                pay("IN_FLIGHT", "2"),
                pay("SUCCEEDED", "3"),
              ],
            }
          : { invoices: [] },
      ),
    );
  });
  t0.after(api.close);
  const b = new LndBackend({ restUrl: api.url, macaroonHex: "00" });
  const txs = await b.listTransactions({});
  assert.deepEqual(
    txs.map((t) => t.state),
    ["settled", "pending", "failed"],
  );
  assert.ok(urls.some((u) => u.includes("include_incomplete=true")));
});
