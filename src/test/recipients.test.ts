import { test } from "node:test";
import assert from "node:assert/strict";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { LndBackend } from "../backends/lnd.js";
import { Allowlist, splitRecipients } from "../recipients.js";
import { FakeLnd, NODE, NODE_KEY, connectTools, listen, makeInvoice } from "./helpers.js";

const address = (a: string) => ({ kind: "address", address: a }) as const;
const invoice = (nodeKey: string | null) => ({ kind: "invoice", nodeKey }) as const;
const l402 = (origin: string) => ({ kind: "l402", origin }) as const;

test("an empty list allows everyone", () => {
  const list = new Allowlist([]);
  for (const r of [address("a@b.co"), invoice(null), l402("https://x.io")]) {
    assert.doesNotThrow(() => list.check(r));
  }
});

test("matches each kind of recipient, and only that kind", () => {
  const list = new Allowlist(
    splitRecipients(
      `Bob@Example.com, @company.org; ${NODE_KEY.toUpperCase()} https://api.example.com/`,
    ),
  );
  for (const r of [
    address("bob@example.com"),
    address(" BOB@example.com "),
    address("anyone@company.org"),
    invoice(NODE_KEY),
    l402("https://api.example.com"),
  ]) {
    assert.doesNotThrow(() => list.check(r), JSON.stringify(r));
  }
  for (const r of [
    address("eve@example.com"),
    address("xbob@example.com"),
    address("bob@example.com.evil.io"),
    address("anyone@sub.company.org"),
    address("anyone@evilcompany.org"),
    address("@company.org@evil.io"),
    invoice(null),
    invoice(NODE_KEY.replace(/.$/, (c) => (c === "0" ? "1" : "0"))),
    l402("http://api.example.com"),
    l402("https://api.example.com:8443"),
    l402("https://api.example.com.evil.io"),
  ]) {
    assert.throws(() => list.check(r), /not among the recipients/, JSON.stringify(r));
  }
});

test("mistyped entries are errors, not silently ignored", () => {
  for (const bad of [
    "bob",
    "example.com",
    NODE_KEY.slice(2),
    "https://api.example.com/path",
    "ftp://example.com",
    "lnbc1...",
  ]) {
    assert.throws(() => new Allowlist([bad]), /ALLOWED_RECIPIENTS: .* not valid/, bad);
  }
});

test("payments to anyone else never reach the wallet", async (t) => {
  const lnd = await new FakeLnd().start();
  const api = await listen((_req, res) => {
    res.writeHead(402, {
      "WWW-Authenticate": `L402 macaroon="m", invoice="${lnd.invoice(1_000_000).bolt11}"`,
    });
    res.end();
  });
  const original = globalThis.fetch;
  let lnurlRequests = 0;
  globalThis.fetch = ((u: URL, init: RequestInit) => {
    if (u.hostname === "127.0.0.1") return original(u, init);
    lnurlRequests++;
    return Promise.reject(new Error("offline"));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
    api.close();
    lnd.close();
  });
  const tools = await connectTools(
    new LndBackend({ restUrl: lnd.url, macaroonHex: "00" }),
    { allowedRecipients: ["bob@example.com", NODE_KEY] },
  );

  const good = await tools.call("pay_invoice", {
    bolt11: lnd.invoice(1_000_000).bolt11,
  });
  assert.equal(good.isError, false, good.text);
  assert.equal(lnd.attempts.length, 1);

  const stranger = secp256k1.keygen().secretKey;
  const refused = [
    ["pay_invoice", { bolt11: makeInvoice(1_000_000, { secretKey: stranger }).bolt11 }],
    // claims to be the allowed node without having its key
    [
      "pay_invoice",
      {
        bolt11: makeInvoice(1_000_000, {
          secretKey: stranger,
          claims: NODE.publicKey,
        }).bolt11,
      },
    ],
    ["pay_lightning_address", { address: "eve@example.com", amount_sats: 10 }],
    ["l402_fetch", { url: `${api.url}/x`, max_sats: 2000 }],
  ] as const;
  for (const [tool, args] of refused) {
    const r = await tools.call(tool, args);
    assert.match(r.text, /not among the recipients/, tool);
  }
  assert.equal(lnd.attempts.length, 1);
  assert.equal(lnurlRequests, 0);
  // looking at the price is still fine
  const quote = await tools.call("l402_fetch", { url: `${api.url}/x` });
  assert.equal(quote.data.amountSats, 1000);
});
