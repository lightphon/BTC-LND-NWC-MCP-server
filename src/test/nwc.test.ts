import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type NWCClient,
  Nip47NetworkError,
  Nip47ReplyTimeoutError,
  Nip47WalletError,
} from "@getalby/sdk";
import { NwcBackend } from "../backends/nwc.js";
import { BackendError, PaymentFailedError } from "../types.js";
import { makeInvoice } from "./helpers.js";

const URL_ =
  `nostr+walletconnect://${"ab".repeat(32)}` +
  `?relay=ws://127.0.0.1:1&secret=${"01".repeat(32)}`;

/** A backend whose wallet behaves as told, without any relay. */
function backendWith(
  wallet: {
    pay?: () => Promise<unknown>;
    lookup?: () => Promise<unknown>;
    list?: (request: ListRequest) => Promise<unknown>;
    make?: () => Promise<unknown>;
  },
  paymentWaitMs?: number,
): NwcBackend {
  const b = new NwcBackend(URL_, paymentWaitMs);
  const refuse = () => Promise.reject(new Error("RESTRICTED"));
  Object.assign((b as unknown as { client: object }).client, {
    payInvoice: wallet.pay ?? refuse,
    lookupInvoice: wallet.lookup ?? refuse,
    listTransactions: wallet.list ?? refuse,
    makeInvoice: wallet.make ?? refuse,
  });
  return b;
}
type ListRequest = Parameters<NWCClient["listTransactions"]>[0];
const failWith = (err: Error) => () => Promise.reject(err);
const inv = makeInvoice(2_100_000);

test("reports amount and hash even if lookup_invoice is not permitted", async () => {
  const b = backendWith({
    pay: async () => ({ preimage: inv.preimage, fees_paid: 1_500 }),
  });
  assert.deepEqual(await b.payInvoice({ bolt11: inv.bolt11 }), {
    preimage: inv.preimage,
    paymentHash: inv.hash,
    amountSats: 2100,
    feeSats: 2, // 1.5 sats, rounded up
  });
});

test("errors that rule out a payment are definitive", async () => {
  for (const err of [
    new Nip47NetworkError("Failed to connect", "OTHER"),
    new Nip47WalletError("over budget", "QUOTA_EXCEEDED"),
    new Nip47WalletError("no route", "PAYMENT_FAILED"),
    new Error("no info event (kind 13194) returned from relay"),
  ]) {
    await assert.rejects(
      backendWith({ pay: failWith(err) }).payInvoice({ bolt11: inv.bolt11 }),
      PaymentFailedError,
      err.message,
    );
  }
});

test("timeouts and generic wallet errors leave the outcome unknown", async () => {
  for (const err of [
    new Nip47ReplyTimeoutError("reply timeout", "INTERNAL"),
    new Nip47WalletError("timeout", "INTERNAL"),
    new Nip47WalletError("a code we have never heard of", "TRY_LATER"),
  ]) {
    await assert.rejects(
      backendWith({ pay: failWith(err) }).payInvoice({ bolt11: inv.bolt11 }),
      (e) => e instanceof BackendError && !(e instanceof PaymentFailedError),
      err.message,
    );
  }
});

test("an unclear outcome is settled by asking the wallet", async () => {
  const lookup = (state: string) => async () => ({
    type: "outgoing",
    state,
    payment_hash: inv.hash,
    preimage: inv.preimage,
    fees_paid: 0,
  });
  const timeout = failWith(new Nip47ReplyTimeoutError("timeout", "INTERNAL"));
  const internal = failWith(new Nip47WalletError("no route", "INTERNAL"));
  const pay = (p: () => Promise<never>, state: string) =>
    backendWith({ pay: p, lookup: lookup(state) }).payInvoice({
      bolt11: inv.bolt11,
    });

  assert.equal((await pay(timeout, "settled")).preimage, inv.preimage);
  await assert.rejects(pay(internal, "failed"), PaymentFailedError);
  // after a timeout "failed" may refer to an earlier attempt
  await assert.rejects(
    pay(timeout, "failed"),
    (e) => !(e instanceof PaymentFailedError),
  );
});

test("finds payments of wallets that only look up incoming invoices", async () => {
  const tx = (state: string, fees_paid = 0) => ({
    type: "outgoing",
    state,
    payment_hash: inv.hash,
    preimage: inv.preimage,
    fees_paid,
  });
  const lookup = failWith(new Nip47WalletError("no such invoice", "NOT_FOUND"));
  const wallet = (...transactions: object[]) => ({
    pay: failWith(new Nip47WalletError("already in progress", "OTHER")),
    lookup,
    list: async (request: ListRequest) => {
      assert.equal(request.type, "outgoing");
      assert.equal(request.unpaid, true);
      return { transactions };
    },
  });
  const outcome = async (...txs: object[]) =>
    (await backendWith(wallet(...txs)).getPaymentOutcomes([inv.hash])).get(
      inv.hash,
    );

  const paid = await backendWith(wallet(tx("settled", 1_500))).payInvoice(inv);
  assert.equal(paid.preimage, inv.preimage);
  assert.equal(paid.feeSats, 2);
  assert.equal((await outcome(tx("pending")))?.state, "pending");
  assert.equal((await outcome(tx("failed")))?.state, "failed");
  // a failed attempt says nothing about the others
  assert.equal((await outcome(tx("failed"), tx("pending")))?.state, "pending");
  assert.equal(await outcome({ ...tx("failed"), payment_hash: "other" }), undefined);
});

test("answers before MCP clients give up on a silent wallet", async () => {
  const silent = backendWith({ pay: () => new Promise(() => undefined) }, 20);
  await assert.rejects(
    silent.payInvoice(inv),
    (e: Error) =>
      !(e instanceof PaymentFailedError) && /no answer from the wallet/.test(e.message),
  );
});

test("lists unfinished payments, over several pages, up to the limit", async () => {
  const states = ["pending", "failed", ...Array<string>(68).fill("settled")];
  const all = states.map((state, i) => ({
    type: "outgoing",
    state,
    payment_hash: String(i),
    amount: 1000,
    created_at: 100 - i,
  }));
  all.push({ ...all[0], type: "incoming", state: "expired" });
  const b = backendWith({
    // like Rizful: between 10 and 50 at a time, only settled ones by default
    list: async ({ limit = 25, offset = 0, unpaid }) => ({
      transactions: all
        .filter((t) => unpaid || t.state === "settled")
        .slice(offset, offset + Math.min(50, Math.max(10, limit))),
    }),
  });
  const three = await b.listTransactions({ limit: 3 });
  assert.deepEqual(
    three.map((t) => t.state),
    ["pending", "failed", "settled"],
  );
  const many = await b.listTransactions({ limit: 100 });
  assert.equal(new Set(many.map((t) => t.type + t.paymentHash)).size, 71);
  assert.equal(many.at(-1)?.state, "failed"); // an expired invoice is final
});

test("an invoice is described by what it says itself", async () => {
  const b = backendWith({ make: async () => ({ invoice: inv.bolt11 }) });
  const made = await b.createInvoice({ amountSats: 2100, expirySeconds: 1e6 });
  assert.equal(made.paymentHash, inv.hash);
  assert.equal(made.amountSats, 2100);
  const lifetime = made.expiresAt - Date.now() / 1000;
  assert.ok(lifetime > 3500 && lifetime <= 3600, String(lifetime));
});

test("explains the Node.js requirement when WebSocket is missing", (t) => {
  const original = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  Reflect.deleteProperty(globalThis, "WebSocket");
  assert.throws(() => new NwcBackend(URL_), /needs Node\.js 22 or newer/);
});
