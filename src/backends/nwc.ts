/**
 * NWC (Nostr Wallet Connect / NIP-47) backend.
 *
 * Works with any NWC-capable wallet: Alby Hub, Rizful, coinos, Primal,
 * Cashu.me, LNbits (nostrclient extension), and many more. The user pastes a
 * `nostr+walletconnect://...` connection string and the agent can operate
 * the wallet within the permissions granted by that connection.
 */
import {
  NWCClient,
  Nip47Error,
  Nip47NetworkError,
  Nip47ReplyTimeoutError,
  Nip47UnsupportedEncryptionError,
  Nip47WalletError,
  type Nip47Transaction,
} from "@getalby/sdk";
import { decodeBolt11 } from "../bolt11.js";
import type {
  Balance,
  CreatedInvoice,
  InvoiceStatus,
  LightningBackend,
  PaymentOutcome,
  PaymentResult,
  Transaction,
} from "../types.js";
import { BackendError, PaymentFailedError } from "../types.js";

const msatToSat = (msat: number): number => Math.floor(msat / 1000);
/** Fees are rounded up so the spending budget never under-counts them. */
const feeToSat = (msat: number): number => Math.ceil(msat / 1000);

/**
 * How long to wait for a payment, and then for the wallet to tell what
 * became of it. Together just under the 60s after which MCP clients usually
 * give up on a call: the agent must get to read "unknown, don't pay again".
 */
const PAYMENT_WAIT_MS = 45_000;
const OUTCOME_LOOKUP_MS = 10_000;
/** Most payments take no longer, so always give them that much. */
const MIN_PAYMENT_WAIT_MS = 5_000;
/** How many recent payments to search for the outcome of one. */
const OUTCOME_LOOKBACK = 200;
/** Alby Hub and Rizful return no more than this at a time. */
const MAX_PAGE = 50;

/** `promise`, or undefined if it takes longer than `ms`. */
async function within<T>(
  ms: number,
  promise: Promise<T>,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Only "settled" and "failed" are final. */
function stateOf(tx: Nip47Transaction): Transaction["state"] {
  if (tx.state === "settled" || tx.settled_at > 0) return "settled";
  // What NIP-47 calls an invoice that nobody paid in time
  const expired = tx.type === "incoming" && String(tx.state) === "expired";
  return tx.state === "failed" || expired ? "failed" : "pending";
}

/**
 * Error codes by which a wallet refuses a payment. Any other code, known
 * (INTERNAL, OTHER) or not, says nothing about the outcome.
 */
const REFUSALS = new Set([
  "RATE_LIMITED",
  "NOT_IMPLEMENTED",
  "INSUFFICIENT_BALANCE",
  "QUOTA_EXCEEDED",
  "RESTRICTED",
  "UNAUTHORIZED",
  "PAYMENT_FAILED",
  "NOT_FOUND",
  "UNSUPPORTED_ENCRYPTION",
  // Not in NIP-47, but used by Alby Hub and Rizful
  "EXPIRED",
  "BAD_REQUEST",
  "INVALID_REQUEST",
  "INVALID_INVOICE",
]);

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * True when the wallet cannot have paid: the request never left, or the
 * wallet refused it. Timeouts and publish errors leave the outcome open.
 */
function isDefiniteFailure(err: unknown): boolean {
  if (!(err instanceof Nip47Error)) return true; // raised before sending
  if (err instanceof Nip47NetworkError) return true;
  if (err instanceof Nip47UnsupportedEncryptionError) return true;
  return err instanceof Nip47WalletError && REFUSALS.has(err.code);
}

export class NwcBackend implements LightningBackend {
  readonly name = "nwc";
  private client: NWCClient;

  constructor(
    connectionString: string,
    private readonly paymentWaitMs = PAYMENT_WAIT_MS,
  ) {
    if (!connectionString.startsWith("nostr+walletconnect://")) {
      throw new BackendError(
        "NWC_CONNECTION_STRING must start with nostr+walletconnect://",
        this.name,
      );
    }
    if (typeof WebSocket === "undefined") {
      throw new BackendError(
        "the NWC backend needs Node.js 22 or newer " +
          `(no WebSocket support in ${process.version})`,
        this.name,
      );
    }
    this.client = new NWCClient({
      nostrWalletConnectUrl: connectionString,
    });
  }

  private wrap(err: unknown): never {
    throw new BackendError(errorMessage(err), this.name);
  }

  async getBalance(): Promise<Balance> {
    try {
      const res = await this.client.getBalance();
      return { balanceSats: msatToSat(res.balance) };
    } catch (err) {
      this.wrap(err);
    }
  }

  async createInvoice(opts: {
    amountSats: number;
    description?: string;
    expirySeconds?: number;
  }): Promise<CreatedInvoice> {
    try {
      const res = await this.client.makeInvoice({
        amount: opts.amountSats * 1000, // msats
        description: opts.description ?? "",
        expiry: opts.expirySeconds,
      });
      // Read the invoice itself: wallets may leave out the other fields, or
      // shorten the expiry (Rizful allows 24 hours at most).
      const invoice = decodeBolt11(res.invoice);
      return {
        bolt11: res.invoice,
        paymentHash: invoice.paymentHash,
        amountSats: invoice.amountSats ?? opts.amountSats,
        description: invoice.description || (opts.description ?? ""),
        expiresAt: invoice.expiresAt,
      };
    } catch (err) {
      this.wrap(err);
    }
  }

  async payInvoice(opts: {
    bolt11: string;
    amountSats?: number;
    waitMs?: number;
  }): Promise<PaymentResult> {
    const invoice = decodeBolt11(opts.bolt11);
    const waitMs = Math.min(
      this.paymentWaitMs,
      Math.max(
        MIN_PAYMENT_WAIT_MS,
        (opts.waitMs ?? Infinity) - OUTCOME_LOOKUP_MS,
      ),
    );
    const result = (preimage: string, feesPaidMsat?: number) => ({
      preimage,
      paymentHash: invoice.paymentHash,
      amountSats: invoice.amountSats ?? opts.amountSats ?? 0,
      feeSats: feesPaidMsat != null ? feeToSat(feesPaidMsat) : 0,
    });
    try {
      const res = await within(
        waitMs,
        this.client.payInvoice({
          invoice: opts.bolt11,
          ...(opts.amountSats ? { amount: opts.amountSats * 1000 } : {}),
        }),
      );
      if (!res) {
        throw new Nip47ReplyTimeoutError(
          `no answer from the wallet after ${Math.round(waitMs / 1000)}s`,
          "INTERNAL",
        );
      }
      return result(res.preimage, res.fees_paid);
    } catch (err) {
      const msg = errorMessage(err);
      if (isDefiniteFailure(err)) throw new PaymentFailedError(msg, this.name);

      // Unclear outcome: ask the wallet before giving up.
      const tx = (await this.findOutgoing([invoice.paymentHash])).get(
        invoice.paymentHash,
      );
      const state = tx && stateOf(tx);
      if (state === "settled" && tx?.preimage) {
        return result(tx.preimage, tx.fees_paid);
      }
      // Trust "failed" only if the wallet had finished with this attempt;
      // after a timeout it could be the state of an earlier one.
      if (state === "failed" && err instanceof Nip47WalletError) {
        throw new PaymentFailedError(msg, this.name);
      }
      throw new BackendError(msg, this.name);
    }
  }

  /** The most recent transactions, unfinished and failed ones included. */
  private async fetchTransactions(
    limit: number,
    type?: "outgoing",
  ): Promise<Nip47Transaction[]> {
    const all: Nip47Transaction[] = [];
    while (all.length < limit) {
      const wanted = Math.min(MAX_PAGE, limit - all.length);
      const { transactions } = await this.client.listTransactions({
        limit: wanted,
        offset: all.length,
        // Without this, wallets only list what is settled: a payment still
        // in flight would look as if it had never happened.
        unpaid: true,
        ...(type ? { type } : {}),
      });
      all.push(...transactions);
      if (transactions.length < wanted) break;
    }
    return all.slice(0, limit); // some wallets return more than asked for
  }

  /** What the wallet knows about these outgoing payments, by payment hash. */
  private async findOutgoing(
    paymentHashes: string[],
  ): Promise<Map<string, Nip47Transaction>> {
    // Ask in both ways: either may not be permitted, and some wallets (like
    // Rizful) look up incoming invoices only.
    const ask = <T>(request: Promise<T>): Promise<T | undefined> =>
      within(OUTCOME_LOOKUP_MS, request).catch(() => undefined);
    const [listed, lookedUp] = await Promise.all([
      ask(this.fetchTransactions(OUTCOME_LOOKBACK, "outgoing")),
      Promise.all(
        paymentHashes.map((payment_hash) =>
          ask(this.client.lookupInvoice({ payment_hash })),
        ),
      ),
    ]);
    const found = new Map<string, Nip47Transaction>();
    const rank = { failed: 0, pending: 1, settled: 2 };
    for (const tx of [...lookedUp, ...(listed ?? [])]) {
      if (tx?.type !== "outgoing" || !paymentHashes.includes(tx.payment_hash)) {
        continue;
      }
      // Of several attempts to pay an invoice, a failed one proves nothing
      const known = found.get(tx.payment_hash);
      if (!known || rank[stateOf(tx)] > rank[stateOf(known)]) {
        found.set(tx.payment_hash, tx);
      }
    }
    return found;
  }

  async getPaymentOutcomes(
    paymentHashes: string[],
  ): Promise<Map<string, PaymentOutcome>> {
    return new Map(
      [...(await this.findOutgoing(paymentHashes))].map(([hash, tx]) => [
        hash,
        {
          state: stateOf(tx),
          feeSats: tx.fees_paid ? feeToSat(tx.fees_paid) : 0,
        },
      ]),
    );
  }

  async lookupInvoice(opts: { paymentHash: string }): Promise<InvoiceStatus> {
    try {
      const res = await this.client.lookupInvoice({
        payment_hash: opts.paymentHash,
      });
      const settled = stateOf(res) === "settled";
      return {
        paymentHash: res.payment_hash,
        settled,
        amountSats: msatToSat(res.amount),
        amountPaidSats: settled ? msatToSat(res.amount) : undefined,
        settledAt: res.settled_at || undefined,
        description: res.description || undefined,
      };
    } catch (err) {
      this.wrap(err);
    }
  }

  async listTransactions(opts: { limit?: number }): Promise<Transaction[]> {
    try {
      const transactions = await this.fetchTransactions(opts.limit ?? 20);
      return transactions.map((tx): Transaction => {
        const state = stateOf(tx);
        return {
          type: tx.type === "incoming" ? "incoming" : "outgoing",
          paymentHash: tx.payment_hash,
          amountSats: msatToSat(tx.amount),
          feeSats: tx.fees_paid != null ? feeToSat(tx.fees_paid) : undefined,
          description: tx.description || undefined,
          settled: state === "settled",
          state,
          timestamp: tx.settled_at || tx.created_at,
        };
      });
    } catch (err) {
      this.wrap(err);
    }
  }

  async close(): Promise<void> {
    this.client.close();
  }
}
