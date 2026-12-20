/**
 * NWC (Nostr Wallet Connect / NIP-47) backend.
 *
 * Works with any NWC-capable wallet: Alby Hub, coinos, Primal, Cashu.me,
 * Mutiny, LNbits (nostrclient extension), and many more. The user pastes a
 * `nostr+walletconnect://...` connection string and the agent can operate
 * the wallet within the permissions granted by that connection.
 */
import {
  NWCClient,
  Nip47Error,
  Nip47NetworkError,
  Nip47UnsupportedEncryptionError,
  Nip47WalletError,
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

/** How long to wait when asking the wallet what became of a payment. */
const OUTCOME_LOOKUP_MS = 10_000;

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * True when the wallet cannot have paid: the request never left, or the
 * wallet answered with a specific refusal (QUOTA_EXCEEDED, PAYMENT_FAILED,
 * ...). Timeouts, publish errors and the generic INTERNAL/OTHER codes say
 * nothing about the outcome.
 */
function isDefiniteFailure(err: unknown): boolean {
  if (!(err instanceof Nip47Error)) return true; // raised before sending
  if (err instanceof Nip47NetworkError) return true;
  if (err instanceof Nip47UnsupportedEncryptionError) return true;
  return (
    err instanceof Nip47WalletError && !["INTERNAL", "OTHER"].includes(err.code)
  );
}

export class NwcBackend implements LightningBackend {
  readonly name = "nwc";
  private client: NWCClient;

  constructor(connectionString: string) {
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
      return {
        bolt11: res.invoice,
        paymentHash: res.payment_hash,
        amountSats: msatToSat(res.amount),
        description: res.description ?? opts.description ?? "",
        expiresAt: res.expires_at ?? 0,
      };
    } catch (err) {
      this.wrap(err);
    }
  }

  async payInvoice(opts: {
    bolt11: string;
    amountSats?: number;
  }): Promise<PaymentResult> {
    const invoice = decodeBolt11(opts.bolt11);
    const result = (preimage: string, feesPaidMsat?: number) => ({
      preimage,
      paymentHash: invoice.paymentHash,
      amountSats: invoice.amountSats ?? opts.amountSats ?? 0,
      feeSats: feesPaidMsat != null ? feeToSat(feesPaidMsat) : 0,
    });
    try {
      const res = await this.client.payInvoice({
        invoice: opts.bolt11,
        ...(opts.amountSats ? { amount: opts.amountSats * 1000 } : {}),
      });
      return result(res.preimage, res.fees_paid);
    } catch (err) {
      const msg = errorMessage(err);
      if (isDefiniteFailure(err)) throw new PaymentFailedError(msg, this.name);

      // Unclear outcome: ask the wallet before giving up.
      const tx = await this.findOutgoing(invoice.paymentHash);
      if (tx?.state === "settled" && tx.preimage) {
        return result(tx.preimage, tx.fees_paid);
      }
      // Trust "failed" only if the wallet had finished with this attempt;
      // after a timeout it could be the state of an earlier one.
      if (tx?.state === "failed" && err instanceof Nip47WalletError) {
        throw new PaymentFailedError(msg, this.name);
      }
      throw new BackendError(msg, this.name);
    }
  }

  private async findOutgoing(paymentHash: string) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const tx = await Promise.race([
        this.client.lookupInvoice({ payment_hash: paymentHash }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), OUTCOME_LOOKUP_MS);
        }),
      ]);
      return tx?.type === "outgoing" ? tx : undefined;
    } catch {
      return undefined; // lookup is optional and often not permitted
    } finally {
      clearTimeout(timer);
    }
  }

  async getPaymentOutcomes(
    paymentHashes: string[],
  ): Promise<Map<string, PaymentOutcome>> {
    const outcomes = new Map<string, PaymentOutcome>();
    await Promise.all(
      paymentHashes.map(async (hash) => {
        const tx = await this.findOutgoing(hash);
        if (!tx) return;
        outcomes.set(hash, {
          state:
            tx.state === "settled" || tx.state === "failed"
              ? tx.state
              : "pending",
          feeSats: tx.fees_paid ? feeToSat(tx.fees_paid) : 0,
        });
      }),
    );
    return outcomes;
  }

  async lookupInvoice(opts: { paymentHash: string }): Promise<InvoiceStatus> {
    try {
      const res = await this.client.lookupInvoice({
        payment_hash: opts.paymentHash,
      });
      const settled =
        res.state === "settled" || Boolean(res.settled_at && res.settled_at > 0);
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
      const res = await this.client.listTransactions({
        limit: opts.limit ?? 20,
      });
      return res.transactions.map((tx): Transaction => {
        const settled =
          tx.state === "settled" || Boolean(tx.settled_at && tx.settled_at > 0);
        return {
          type: tx.type === "incoming" ? "incoming" : "outgoing",
          paymentHash: tx.payment_hash,
          amountSats: msatToSat(tx.amount),
          feeSats: tx.fees_paid != null ? feeToSat(tx.fees_paid) : undefined,
          description: tx.description || undefined,
          settled,
          state: settled
            ? "settled"
            : tx.state === "failed"
              ? "failed"
              : "pending",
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
