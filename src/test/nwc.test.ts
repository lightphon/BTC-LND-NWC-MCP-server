import { test } from "node:test";
import assert from "node:assert/strict";
import {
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
function backendWith(wallet: {
  pay: () => Promise<unknown>;
  lookup?: () => Promise<unknown>;
}): NwcBackend {
  const b = new NwcBackend(URL_);
  Object.assign((b as unknown as { client: object }).client, {
    payInvoice: wallet.pay,
    lookupInvoice:
      wallet.lookup ?? (() => Promise.reject(new Error("RESTRICTED"))),
  });
  return b;
}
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

test("explains the Node.js requirement when WebSocket is missing", (t) => {
  const original = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  Reflect.deleteProperty(globalThis, "WebSocket");
  assert.throws(() => new NwcBackend(URL_), /needs Node\.js 22 or newer/);
});
