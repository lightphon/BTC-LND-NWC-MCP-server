import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { cleanText } from "../approval.js";
import { LndBackend } from "../backends/lnd.js";
import { FakeLnd, connectTools } from "./helpers.js";

let lnd: FakeLnd;
before(async () => {
  lnd = await new FakeLnd().start();
});
after(() => lnd.close());
beforeEach(() => {
  lnd.attempts = [];
});

const backend = (): LndBackend =>
  new LndBackend({ restUrl: lnd.url, macaroonHex: "00" });
const LIMIT = { confirmAboveSats: 100 };

/** Raw request: fetch() would not let us forge these headers. */
function http(
  url: string,
  { method = "GET", headers = {}, body = "" } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const post = (url: string, decision: string, headers = {}) =>
  http(url, { method: "POST", headers, body: `decision=${decision}` });

/** Tools for a client that can't ask; the pages opened end up in `urls`. */
async function withBrowser(
  approvalWaitMs: number,
  onOpen: (url: string) => void = () => undefined,
) {
  const urls: string[] = [];
  const tools = await connectTools(backend(), LIMIT, {
    approvalWaitMs,
    openUrl: (url) => {
      urls.push(url);
      onOpen(url);
    },
  });
  return { ...tools, urls };
}

test("small payments go through without asking", async () => {
  const t = await connectTools(backend(), LIMIT, {
    elicit: () => assert.fail("must not ask"),
  });
  const r = await t.call("pay_invoice", { bolt11: lnd.invoice(100_000).bolt11 });
  assert.equal(r.isError, false);
});

test("the MCP client asks, and only an explicit yes pays", async () => {
  let answer: ElicitResult = { action: "accept", content: { approve: true } };
  let question = "";
  const t = await connectTools(backend(), LIMIT, {
    elicit: async (p) => {
      question = p.message;
      return answer;
    },
    openUrl: () => assert.fail("must not open a browser"),
  });
  const pay = () =>
    t.call("pay_invoice", { bolt11: lnd.invoice(101_000).bolt11 });

  assert.equal((await pay()).isError, false);
  assert.match(question, /Pay 101 sats \(plus up to 2 sats of fees\) to node 0/);
  assert.match(question, /written by the recipient: "test"/);

  for (const [a, re] of [
    [{ action: "accept", content: { approve: false } }, /DECLINED/],
    [{ action: "accept", content: {} }, /DECLINED/],
    [{ action: "accept" }, /DECLINED/],
    [{ action: "decline" }, /DECLINED/],
    [{ action: "cancel" }, /did not answer/],
  ] as [ElicitResult, RegExp][]) {
    answer = a;
    assert.match((await pay()).text, re, JSON.stringify(a));
  }
  assert.equal(lnd.attempts.length, 1);
  assert.equal(await t.spent(), 101);
});

test("nothing is paid once the call has been cancelled", async () => {
  const cancel = new AbortController();
  const t = await connectTools(backend(), LIMIT, {
    elicit: async () => {
      cancel.abort();
      await new Promise((r) => setTimeout(r, 50));
      return { action: "accept", content: { approve: true } };
    },
  });
  await assert.rejects(
    t.call("pay_invoice", { bolt11: lnd.invoice(500_000).bolt11 }, cancel.signal),
  );
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(lnd.attempts.length, 0);
  assert.equal(await t.spent(), 0);
});

test("cancelling while the address is being resolved stops the payment", async (t0) => {
  const original = globalThis.fetch;
  t0.after(() => {
    globalThis.fetch = original;
  });
  const cancel = new AbortController();
  globalThis.fetch = (async (u: URL) => {
    if (u.pathname.includes("lnurlp")) {
      return Response.json({
        tag: "payRequest",
        callback: "https://pay.example.com/cb",
      });
    }
    cancel.abort();
    await new Promise((r) => setTimeout(r, 50));
    return Response.json({ pr: lnd.invoice(50_000).bolt11 });
  }) as typeof fetch;
  const t = await connectTools(backend(), LIMIT);
  await assert.rejects(
    t.call(
      "pay_lightning_address",
      { address: "bob@example.com", amount_sats: 50 },
      cancel.signal,
    ),
  );
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(lnd.attempts.length, 0);
});

test("other clients get a page in the browser", async () => {
  const t = await withBrowser(2_000, (url) => void post(url, "approve"));
  const r = await t.call("pay_invoice", { bolt11: lnd.invoice(500_000).bolt11 });
  assert.equal(r.isError, false, r.text);
  assert.equal(t.urls.length, 1);
  assert.match(t.urls[0], /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{32}$/);
});

test("an approval given late is used by the next call, once", async () => {
  const t = await withBrowser(50);
  const { bolt11 } = lnd.invoice(500_000);
  const pay = () => t.call("pay_invoice", { bolt11 });

  const first = await pay();
  assert.match(first.text, /Nothing was paid yet.*same arguments/);
  assert.ok(!first.text.includes(t.urls[0].split("/").pop()!)); // agent can't see it
  await pay();
  assert.equal(t.urls.length, 1, "the page must not be opened again");

  const page = await http(t.urls[0]);
  assert.match(page.text, /500 sats/);
  assert.match((await post(t.urls[0], "approve")).text, /Approved/);
  assert.equal(lnd.attempts.length, 0, "approving alone must not pay");
  assert.equal((await pay()).isError, false);

  assert.match((await pay()).text, /Nothing was paid yet/);
  assert.equal(t.urls.length, 2);
  assert.equal(lnd.attempts.length, 1);
});

test("an approval covers one amount and recipient only", async () => {
  const t = await withBrowser(50);
  const { bolt11 } = lnd.invoice(500_000);
  await t.call("pay_invoice", { bolt11 });
  await post(t.urls[0], "approve");
  const other = await t.call("pay_invoice", {
    bolt11: lnd.invoice(500_000).bolt11,
  });
  assert.match(other.text, /Nothing was paid yet/);
  assert.equal(lnd.attempts.length, 0);

  // an invoice without amount can be paid with any
  const open = lnd.invoice(0).bolt11;
  const pay = (amount_sats: number) =>
    t.call("pay_invoice", { bolt11: open, amount_sats });
  await pay(200);
  await post(t.urls[2], "approve");
  assert.match((await pay(4_000)).text, /Nothing was paid yet/);
  assert.equal(lnd.attempts.length, 0);
  assert.equal((await pay(200)).isError, false);
});

test("waiting for approval leaves less time to the payment", async () => {
  const b = backend();
  let waitMs = 0;
  b.payInvoice = async (opts) => {
    waitMs = opts.waitMs ?? Infinity;
    return { preimage: "", paymentHash: "", amountSats: 500, feeSats: 0 };
  };
  const t = await connectTools(b, LIMIT, {
    openUrl: (url) => void setTimeout(() => void post(url, "approve"), 300),
  });
  await t.call("pay_invoice", { bolt11: lnd.invoice(500_000).bolt11 });
  assert.ok(waitMs > 50_000 && waitMs <= 54_700, String(waitMs));
});

test("declining on the page stops the payment", async () => {
  const t = await withBrowser(2_000, (url) => void post(url, "decline"));
  const r = await t.call("pay_invoice", { bolt11: lnd.invoice(500_000).bolt11 });
  assert.match(r.text, /DECLINED/);
  assert.equal(lnd.attempts.length, 0);
});

test("the page can't be answered from another site or by guessing", async () => {
  const t = await withBrowser(50);
  const { bolt11 } = lnd.invoice(500_000);
  const pay = () => t.call("pay_invoice", { bolt11 });
  await pay();
  const [url] = t.urls;
  const { origin, port } = new URL(url);

  const tries = await Promise.all([
    post(url, "approve", { "Sec-Fetch-Site": "cross-site" }),
    post(url, "approve", { Host: `evil.example.com:${port}` }),
    post(`${origin}/${"A".repeat(32)}`, "approve"),
    post(`${origin}/`, "approve"),
    post(url, "yes"),
    http(`${url}?decision=approve`),
  ]);
  assert.deepEqual(tries.map((r) => r.status), [403, 403, 404, 404, 400, 404]);
  assert.match((await pay()).text, /Nothing was paid yet/);
  assert.equal(lnd.attempts.length, 0);
});

test("limits are checked before bothering anyone", async () => {
  const t = await withBrowser(50, () => assert.fail("must not ask"));
  const r = await t.call("pay_invoice", {
    bolt11: lnd.invoice(20_000_000).bolt11,
  });
  assert.match(r.text, /per-payment limit/);
});

test("open questions are dropped when the client goes away", async () => {
  const t = await withBrowser(60_000);
  const pending = t.call("pay_invoice", { bolt11: lnd.invoice(500_000).bolt11 });
  while (t.urls.length === 0) await new Promise((r) => setTimeout(r, 10));
  t.closeTools();
  assert.match((await pending).text, /did not answer/);
  assert.equal(lnd.attempts.length, 0);
});

test("text supplied by the recipient can't fake the question", async () => {
  assert.equal(cleanText("a\n\nTo: \u202Ebob\u0000  x"), "a To: bob x");
  assert.equal(cleanText("x".repeat(300)).length, 201);

  const original = globalThis.fetch;
  globalThis.fetch = (async (u: URL) =>
    Response.json(
      u.pathname.includes("lnurlp")
        ? {
            tag: "payRequest",
            callback: "https://pay.example.com/cb",
            metadata: JSON.stringify([
              ["text/plain", '</dd><button value="approve">"free"</button>'],
            ]),
          }
        : { pr: lnd.invoice(500_000).bolt11 },
    )) as typeof fetch;
  try {
    const t = await withBrowser(50);
    await t.call("pay_lightning_address", {
      address: "bob@example.com",
      amount_sats: 500,
    });
    const { text } = await http(t.urls[0]);
    assert.equal(text.match(/<button/g)?.length, 2); // ours only
    assert.match(text, /bob@example\.com/);
    assert.match(text, /&#60;button/);

    // every call gets a new invoice, but it is the same payment
    await post(t.urls[0], "approve");
    const again = await t.call("pay_lightning_address", {
      address: "bob@example.com",
      amount_sats: 500,
    });
    assert.equal(again.isError, false, again.text);
  } finally {
    globalThis.fetch = original;
  }
});
