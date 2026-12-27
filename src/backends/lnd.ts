/**
 * LND backend over the REST API (v0.18+).
 *
 * Auth is a hex-encoded macaroon sent in the Grpc-Metadata-macaroon header.
 * LND ships with a self-signed TLS certificate, so we support either
 * pinning `tls.cert` (recommended) or skipping verification explicitly.
 */
import { readFileSync } from "node:fs";
import { Agent, fetch as undiciFetch } from "undici";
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

export interface LndOptions {
  restUrl: string;
  macaroonHex: string;
  tlsCertPath?: string;
  skipCertVerify?: boolean;
  /** How long payInvoice waits for a final outcome. Default 55s. */
  paymentWaitMs?: number;
}

/** LND stops looking for a route this long before we stop waiting for it. */
const ROUTING_MARGIN_SECONDS = 10;
/** Just under the 60s after which MCP clients usually give up on a call. */
const DEFAULT_PAYMENT_WAIT_MS = 55_000;
/** Every other REST call is expected to answer quickly. */
const REQUEST_TIMEOUT_MS = 30_000;

const b64ToHex = (b64: string): string =>
  Buffer.from(b64, "base64").toString("hex");

interface LndListedPayment {
  payment_hash: string;
  status: string;
  value_sat: string;
  fee_sat: string;
  fee_msat?: string;
  creation_date: string;
}

/** How many recent payments to search for the outcome of one. */
const OUTCOME_LOOKBACK = 500;

const paymentState = (status: string): PaymentOutcome["state"] =>
  status === "SUCCEEDED"
    ? "settled"
    : status === "FAILED"
      ? "failed"
      : "pending";

/** Rounded up, so the spending budget never under-counts fees. */
const feeSatsOf = (p: { fee_sat: string; fee_msat?: string }): number =>
  p.fee_msat != null
    ? Math.ceil(Number(p.fee_msat) / 1000)
    : Number(p.fee_sat);

interface RpcError {
  code?: number;
  message?: string;
}

/** The error object of an LND response body, in either of its two shapes. */
function parseRpcError(text: string): RpcError | undefined {
  try {
    const body = JSON.parse(text) as RpcError & { error?: unknown };
    return body.error && typeof body.error === "object"
      ? (body.error as RpcError)
      : body;
  } catch {
    return undefined;
  }
}

/** gRPC codes that leave the result open: Canceled, DeadlineExceeded, Unavailable. */
const INCONCLUSIVE_RPC_CODES = new Set([1, 4, 14]);

const isDefiniteRpcError = (err: RpcError | undefined): boolean =>
  typeof err?.code === "number" && !INCONCLUSIVE_RPC_CODES.has(err.code);

const errorCause = (err: unknown): { code?: string; message?: string } =>
  (err as { cause?: { code?: string; message?: string } } | undefined)?.cause ??
  {};

/** True when the request cannot have reached LND at all. */
function neverConnected(err: unknown): boolean {
  const code = errorCause(err).code ?? "";
  return (
    [
      "ECONNREFUSED",
      "ENOTFOUND",
      "EAI_AGAIN",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "UND_ERR_CONNECT_TIMEOUT",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "CERT_HAS_EXPIRED",
    ].includes(code) || code.startsWith("ERR_TLS_CERT_")
  );
}

/** fetch() hides the useful part ("fetch failed") in `cause`. */
function describeFetchError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const { code, message } = errorCause(err);
  const detail = message || code;
  return detail ? `${msg} (${detail})` : msg;
}

export class LndBackend implements LightningBackend {
  readonly name = "lnd";
  private baseUrl: string;
  private macaroon: string;
  private dispatcher?: Agent;
  private paymentWaitMs: number;

  constructor(opts: LndOptions) {
    if (!/^[0-9a-fA-F]+$/.test(opts.macaroonHex)) {
      throw new BackendError(
        "LND_MACAROON_HEX must be the macaroon encoded as hex " +
          "(e.g. `xxd -ps -u -c 1000 admin.macaroon`)",
        this.name,
      );
    }
    this.baseUrl = opts.restUrl.replace(/\/+$/, "");
    this.macaroon = opts.macaroonHex;
    this.paymentWaitMs = opts.paymentWaitMs ?? DEFAULT_PAYMENT_WAIT_MS;

    if (opts.tlsCertPath) {
      this.dispatcher = new Agent({
        connect: { ca: readFileSync(opts.tlsCertPath) },
      });
    } else if (opts.skipCertVerify) {
      this.dispatcher = new Agent({
        connect: { rejectUnauthorized: false },
      });
    }
  }

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    let res;
    let text: string;
    try {
      res = await undiciFetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "Grpc-Metadata-macaroon": this.macaroon,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        dispatcher: this.dispatcher,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      throw new BackendError(
        `cannot reach LND REST API at ${this.baseUrl}: ` +
          describeFetchError(err),
        this.name,
      );
    }
    if (!res.ok) {
      let detail = text;
      try {
        detail = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        /* keep raw text */
      }
      throw new BackendError(`HTTP ${res.status}: ${detail}`, this.name);
    }
    return JSON.parse(text) as T;
  }

  async getBalance(): Promise<Balance> {
    const res = await this.request<{ local_balance?: { sat?: string } }>(
      "GET",
      "/v1/balance/channels",
    );
    return { balanceSats: Number(res.local_balance?.sat ?? 0) };
  }

  async createInvoice(opts: {
    amountSats: number;
    description?: string;
    expirySeconds?: number;
  }): Promise<CreatedInvoice> {
    const res = await this.request<{
      payment_request: string;
      r_hash: string;
    }>("POST", "/v1/invoices", {
      value: String(opts.amountSats),
      memo: opts.description ?? "",
      expiry: String(opts.expirySeconds ?? 3600),
    });
    return {
      bolt11: res.payment_request,
      paymentHash: b64ToHex(res.r_hash),
      amountSats: opts.amountSats,
      description: opts.description ?? "",
      expiresAt:
        Math.floor(Date.now() / 1000) + (opts.expirySeconds ?? 3600),
    };
  }

  async payInvoice(opts: {
    bolt11: string;
    amountSats?: number;
    maxFeeSats?: number;
    waitMs?: number;
  }): Promise<PaymentResult> {
    const waitMs = Math.min(this.paymentWaitMs, opts.waitMs ?? Infinity);
    // Uses the router v2 endpoint: it streams JSON lines and the final
    // line contains the terminal payment state.
    const body: Record<string, unknown> = {
      payment_request: opts.bolt11,
      timeout_seconds: Math.max(
        5,
        Math.round(waitMs / 1000) - ROUTING_MARGIN_SECONDS,
      ),
      fee_limit_sat: String(opts.maxFeeSats ?? 10),
    };
    if (opts.amountSats) body.amt = String(opts.amountSats);

    let text: string;
    let status: number;
    try {
      const res = await undiciFetch(`${this.baseUrl}/v2/router/send`, {
        method: "POST",
        headers: {
          "Grpc-Metadata-macaroon": this.macaroon,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        dispatcher: this.dispatcher,
        // Once HTLCs are in flight LND keeps the stream open until they
        // resolve, which a "hold invoice" can delay for hours. Stop
        // waiting (LND carries on) and report the outcome as unknown.
        signal: AbortSignal.timeout(waitMs),
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      const msg = describeFetchError(err);
      if (neverConnected(err)) {
        throw new PaymentFailedError(
          `cannot reach LND REST API at ${this.baseUrl}: ${msg}`,
          this.name,
        );
      }
      throw new BackendError(
        `lost track of the payment while waiting for LND: ${msg}`,
        this.name,
      );
    }
    if (status >= 400) {
      const detail = `HTTP ${status}: ${text}`;
      // An error from LND itself means the payment was not started. A
      // gateway error (proxy, timeout) says nothing about what LND did.
      throw (status < 500 && status !== 408) ||
        isDefiniteRpcError(parseRpcError(text))
        ? new PaymentFailedError(detail, this.name)
        : new BackendError(detail, this.name);
    }

    // Each line is {"result": {...payment}} — take the last parseable one.
    interface LndPayment {
      status: string;
      payment_hash: string;
      payment_preimage: string;
      value_sat: string;
      fee_sat: string;
      fee_msat?: string;
      failure_reason?: string;
    }
    let last: LndPayment | undefined;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: { result?: LndPayment; error?: RpcError };
      try {
        parsed = JSON.parse(trimmed) as typeof parsed;
      } catch {
        continue; // skip malformed line
      }
      if (parsed.error) {
        const msg = parsed.error.message ?? "payment stream error";
        // Before any update the payment was rejected outright; after one
        // it is already under way and may still settle.
        throw !last && isDefiniteRpcError(parsed.error)
          ? new PaymentFailedError(msg, this.name)
          : new BackendError(msg, this.name);
      }
      if (parsed.result) last = parsed.result;
    }
    if (!last) {
      throw new BackendError("empty payment response from LND", this.name);
    }
    if (last.status === "FAILED") {
      throw new PaymentFailedError(
        `payment FAILED${
          last.failure_reason ? `: ${last.failure_reason}` : ""
        }`,
        this.name,
      );
    }
    if (last.status !== "SUCCEEDED") {
      throw new BackendError(`payment is still ${last.status}`, this.name);
    }
    return {
      preimage: last.payment_preimage,
      paymentHash: last.payment_hash,
      amountSats: Number(last.value_sat),
      feeSats: feeSatsOf(last),
    };
  }

  async lookupInvoice(opts: { paymentHash: string }): Promise<InvoiceStatus> {
    const res = await this.request<{
      settled: boolean;
      value: string;
      amt_paid_sat: string;
      settle_date: string;
      memo: string;
      r_hash: string;
    }>("GET", `/v1/invoice/${opts.paymentHash}`);
    return {
      paymentHash: opts.paymentHash,
      settled: res.settled,
      amountSats: Number(res.value),
      amountPaidSats: res.settled ? Number(res.amt_paid_sat) : undefined,
      settledAt: res.settled ? Number(res.settle_date) : undefined,
      description: res.memo || undefined,
    };
  }

  /** The most recent payments, unfinished ones included. */
  private async listPayments(limit: number): Promise<LndListedPayment[]> {
    const res = await this.request<{ payments?: LndListedPayment[] }>(
      "GET",
      // include_incomplete: a payment still in flight must be visible,
      // or it looks as if it never happened and gets paid again.
      `/v1/payments?max_payments=${limit}&reversed=true&include_incomplete=true`,
    );
    return res.payments ?? [];
  }

  async getPaymentOutcomes(
    paymentHashes: string[],
  ): Promise<Map<string, PaymentOutcome>> {
    const wanted = new Set(paymentHashes);
    return new Map(
      (await this.listPayments(OUTCOME_LOOKBACK))
        .filter((p) => wanted.has(p.payment_hash))
        .map((p) => [
          p.payment_hash,
          { state: paymentState(p.status), feeSats: feeSatsOf(p) },
        ]),
    );
  }

  async listTransactions(opts: { limit?: number }): Promise<Transaction[]> {
    const limit = opts.limit ?? 20;
    const [invoices, payments] = await Promise.all([
      this.request<{
        invoices?: {
          r_hash: string;
          settled: boolean;
          state?: string;
          amt_paid_sat: string;
          value: string;
          memo: string;
          settle_date: string;
          creation_date: string;
        }[];
      }>(
        "GET",
        `/v1/invoices?num_max_invoices=${limit}&reversed=true`,
      ),
      this.listPayments(limit),
    ]);

    const txs: Transaction[] = [];
    for (const inv of invoices.invoices ?? []) {
      txs.push({
        type: "incoming",
        paymentHash: b64ToHex(inv.r_hash),
        amountSats: Number(inv.settled ? inv.amt_paid_sat : inv.value),
        description: inv.memo || undefined,
        settled: inv.settled,
        state: inv.settled
          ? "settled"
          : inv.state === "CANCELED"
            ? "failed"
            : "pending",
        timestamp: Number(inv.settled ? inv.settle_date : inv.creation_date),
      });
    }
    for (const pay of payments) {
      txs.push({
        type: "outgoing",
        paymentHash: pay.payment_hash,
        amountSats: Number(pay.value_sat),
        feeSats: feeSatsOf(pay),
        settled: pay.status === "SUCCEEDED",
        state: paymentState(pay.status),
        timestamp: Number(pay.creation_date),
      });
    }
    txs.sort((a, b) => b.timestamp - a.timestamp);
    return txs.slice(0, limit);
  }

  async close(): Promise<void> {
    // destroy(), not close(): close() waits for pending requests, so one
    // unanswered request would block shutdown.
    await this.dispatcher?.destroy();
  }
}
