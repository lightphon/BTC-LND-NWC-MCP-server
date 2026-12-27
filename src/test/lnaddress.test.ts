import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLightningAddress } from "../lnaddress.js";

test("rejects malformed lightning addresses without network calls", async () => {
  for (const bad of [
    "not-an-address",
    "user@",
    "@domain.com",
    "user@domain",
    "user domain.com",
    "",
  ]) {
    await assert.rejects(
      () => resolveLightningAddress(bad, 1000),
      /not a valid Lightning address/,
      `expected "${bad}" to be rejected`,
    );
  }
});

const mockLnurlFetch = (callback: string): typeof fetch =>
  (async () =>
    new Response(
      JSON.stringify({
        tag: "payRequest",
        callback,
        minSendable: 1000,
        maxSendable: 100_000_000,
        metadata: JSON.stringify([["text/plain", "test"]]),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

test("refuses non-HTTPS and private-host LNURL callbacks (SSRF guard)", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  for (const [cb, re] of [
    ["http://evil.example.com/pay", /non-HTTPS/],
    ["https://127.0.0.1/pay", /suspicious/],
    ["https://localhost/pay", /suspicious/],
    ["https://router.local/pay", /suspicious/],
    ["https://[::1]/pay", /suspicious/],
    ["https://localhost./pay", /suspicious/],
    ["https://router/pay", /suspicious/],
  ] as const) {
    globalThis.fetch = mockLnurlFetch(cb);
    await assert.rejects(
      () => resolveLightningAddress("user@example.com", 1000),
      re,
      `expected callback "${cb}" to be rejected`,
    );
  }
});

test("refuses addresses on local names before any request", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    return Response.json({});
  }) as typeof fetch;
  for (const address of ["bob@router.local", "bob@metadata.google.internal"]) {
    await assert.rejects(
      () => resolveLightningAddress(address, 1000),
      /suspicious/,
    );
  }
  assert.equal(requests, 0);
});

test("asks for the lowercase address, which the allowlist has checked", async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (u: URL) => {
    seen.push(u.href);
    return Response.json({ status: "ERROR", reason: "stop" });
  });
  await assert.rejects(resolveLightningAddress(" Bob@Example.com", 1000), /stop/);
  assert.deepEqual(seen, ["https://example.com/.well-known/lnurlp/bob"]);
});

test("gives up on a server that sends too much", async (t) => {
  let sent = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const chunk = new TextEncoder().encode(" ".repeat(100_000));
    return new Response(
      new ReadableStream({
        pull(c) {
          sent++;
          c.enqueue(chunk);
        },
      }),
    );
  });
  await assert.rejects(
    resolveLightningAddress("bob@example.com", 1000),
    /too much data/,
  );
  assert.ok(sent < 20, String(sent));
});

test("follows redirects only to public HTTPS hosts", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  let target = "";
  const seen: string[] = [];
  globalThis.fetch = (async (u: URL, init: RequestInit) => {
    assert.equal(init.redirect, "manual");
    seen.push(u.href);
    if (u.hostname === "www.example.com") {
      return Response.json({ status: "ERROR", reason: "reached" });
    }
    return new Response(null, { status: 302, headers: { location: target } });
  }) as typeof fetch;
  const resolve = () => resolveLightningAddress("user@example.com", 1000);

  for (const [to, re] of [
    ["http://127.0.0.1:8080/admin", /non-HTTPS/],
    ["https://127.0.0.1/admin", /suspicious/],
    ["https://router.local/", /suspicious/],
  ] as const) {
    target = to;
    await assert.rejects(resolve, re);
    assert.ok(!seen.includes(to));
  }
  target = "https://www.example.com/lnurlp";
  await assert.rejects(resolve, /reached/);
  target = "https://example.com/loop";
  await assert.rejects(resolve, /too many redirects/);
});
