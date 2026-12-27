import { test } from "node:test";
import assert from "node:assert/strict";
import { LndBackend } from "../backends/lnd.js";
import { FakeLnd, connectTools, listen } from "./helpers.js";

/**
 * An API selling /a and /b separately: each has its own macaroon.
 * /free/* is covered by the token of /a as well.
 */
async function setup(t: { after: (fn: () => void) => void }) {
  const lnd = await new FakeLnd().start();
  const state = {
    expired: new Set<string>(),
    dropPaid: false,
    /** Never stops sending /a. */
    endless: false,
  };
  const api = await listen((req, res) => {
    const item = req.url?.startsWith("/free/") ? "a" : req.url!.slice(1, 2);
    const auth = req.headers.authorization;
    if (auth?.startsWith(`L402 mac-${item}:`) && !state.expired.has(item)) {
      if (state.dropPaid) return void res.socket?.destroy();
      if (state.endless) {
        const send = (): void => {
          while (!res.destroyed && res.write("x".repeat(65_536)));
        };
        res.on("drain", send);
        return send();
      }
      return res.end(`content of ${req.url}`);
    }
    const inv = lnd.invoice(item === "a" ? 1_000_000 : 500_000);
    res.writeHead(402, {
      "WWW-Authenticate": `L402 macaroon="mac-${item}", invoice="${inv.bolt11}"`,
    });
    res.end();
  });
  t.after(() => {
    api.close();
    lnd.close();
  });
  const tools = await connectTools(
    new LndBackend({ restUrl: lnd.url, macaroonHex: "00" }),
  );
  return {
    lnd,
    state,
    fetch: (path: string, max_sats?: number) =>
      tools.call("l402_fetch", { url: api.url + path, max_sats }),
    tokens: async () => (await tools.call("l402_tokens")).data.tokens,
    forget: () => tools.call("l402_tokens", { forget_origin: api.url }),
  };
}

test("a quote for one URL keeps the token paid for another", async (t) => {
  const s = await setup(t);
  assert.equal((await s.fetch("/a", 1000)).data.body, "content of /a");

  const quote = await s.fetch("/b");
  assert.equal(quote.data.paymentRequired, true);
  assert.equal(quote.data.amountSats, 500);

  const again = await s.fetch("/a");
  assert.equal(again.data.usedCachedToken, true);
  assert.equal(again.data.body, "content of /a");
  assert.equal(s.lnd.attempts.length, 1);
});

test("tokens for several URLs live side by side", async (t) => {
  const s = await setup(t);
  await s.fetch("/a", 1000);
  await s.fetch("/b", 1000);
  for (const path of ["/a", "/b", "/a", "/free/x"]) {
    assert.equal((await s.fetch(path)).data.body, `content of ${path}`);
  }
  assert.equal(s.lnd.attempts.length, 2);
  assert.equal((await s.tokens()).length, 2);
});

test("an expired token is dropped and can be bought again", async (t) => {
  const s = await setup(t);
  await s.fetch("/a", 1000);
  s.state.expired.add("a");
  assert.equal((await s.fetch("/a")).data.paymentRequired, true);
  assert.equal((await s.tokens()).length, 0);
});

test("a failure after paying says so, and a retry is free", async (t) => {
  const s = await setup(t);
  s.state.dropPaid = true;
  const r = await s.fetch("/a", 1000);
  assert.ok(r.isError);
  assert.match(r.text, /payment SUCCEEDED \(1000 sats/);
  assert.match(r.text, /not be charged twice/);

  s.state.dropPaid = false;
  assert.equal((await s.fetch("/a", 1000)).data.body, "content of /a");
  assert.equal(s.lnd.attempts.length, 1);
});

test("a server that takes the money and nothing else is paid once", async (t) => {
  const s = await setup(t);
  s.state.expired.add("a");
  const first = await s.fetch("/a", 1000);
  assert.match(first.text, /payment SUCCEEDED.*still asks for payment/);
  assert.match((await s.fetch("/a", 1000)).text, /Not paying again: 1000 sats/);
  assert.equal((await s.fetch("/a")).data.paymentRequired, true); // still a quote
  assert.equal(s.lnd.attempts.length, 1);

  s.state.expired.clear(); // it was only slow to notice the payment
  assert.equal((await s.fetch("/a", 1000)).data.body, "content of /a");
  s.state.expired.add("a"); // now it really has expired
  await s.fetch("/a", 1000);
  assert.equal(s.lnd.attempts.length, 2);

  await s.forget(); // the user's way out
  await s.fetch("/a", 1000);
  assert.equal(s.lnd.attempts.length, 3);
});

test("the same URL is not bought twice at the same time", async (t) => {
  const s = await setup(t);
  const both = await Promise.all([s.fetch("/a", 1000), s.fetch("/a", 1000)]);
  assert.equal(s.lnd.attempts.length, 1);
  assert.match(both.find((r) => r.isError)!.text, /already being paid/);
  assert.equal((await s.fetch("/a", 1000)).data.body, "content of /a");
  assert.equal(s.lnd.attempts.length, 1);
});

test("a response without end is cut off", async (t) => {
  const s = await setup(t);
  s.state.endless = true;
  const r = await s.fetch("/a", 1000);
  assert.equal(r.data.body.length, 100_000);
  assert.equal(r.data.bodyTruncated, true);
});

test("forget_origin drops every token of the origin", async (t) => {
  const s = await setup(t);
  await s.fetch("/a", 1000);
  await s.fetch("/b", 1000);
  await s.forget();
  assert.equal((await s.tokens()).length, 0);
});
