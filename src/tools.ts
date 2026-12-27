/**
 * MCP tool registrations.
 *
 * Every tool returns a JSON payload in a text content block so agents can
 * parse results reliably. Errors are returned as isError results with a
 * human-readable message instead of crashing the server.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config.js";
import type { LightningBackend, PaymentResult } from "./types.js";
import { PaymentFailedError } from "./types.js";
import { Approver } from "./approval.js";
import { BudgetExceededError, SpendingGuard } from "./safety.js";
import { decodeBolt11, type DecodedInvoice } from "./bolt11.js";
import { readText } from "./http.js";
import type { Ledger } from "./ledger.js";
import { Allowlist, describeRecipient, type Recipient } from "./recipients.js";
import { resolveLightningAddress } from "./lnaddress.js";
import {
  L402TokenStore,
  type L402Token,
  buildL402Header,
  parseL402Challenge,
  resourceKey,
  verifyPreimage,
} from "./l402.js";

/**
 * MCP clients usually give up on a call after 60s. The agent would then not
 * learn what became of the payment and might make it again, so be done
 * before that, whatever else the call has spent time on.
 */
const CALL_MS = 55_000;

/** How long a payment may take in a call that began at `startedAt`. */
function paymentWaitMs(startedAt: number): number {
  const left = CALL_MS - (Date.now() - startedAt);
  // Nobody has given up although the time is over: a patient client
  return left > 0 ? left : CALL_MS;
}

/** Max characters of a response body returned to the agent. */
const L402_MAX_BODY_CHARS = 100_000;

/** Only https URLs are allowed, plus http for local development hosts. */
function validateL402Url(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" is not a valid URL`);
  }
  const host = url.hostname.toLowerCase();
  const isLocal =
    host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) {
    throw new Error(
      "l402_fetch only supports https:// URLs " +
        "(http:// is allowed for localhost only)",
    );
  }
  return url;
}

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const ok = (payload: unknown) => ({
  content: [
    { type: "text" as const, text: JSON.stringify(payload, null, 2) },
  ],
});

const fail = (err: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: `Error: ${messageOf(err)}`,
    },
  ],
  isError: true,
});

export interface ToolsOptions {
  /** Where the 24h budget is recorded. Default: in memory. */
  ledger?: Ledger;
  /** How to show the approval page to the user. Default: their browser. */
  openUrl?: (url: string) => void;
  /** How long a call waits for an answer on that page. */
  approvalWaitMs?: number;
}

/** Throws if the configuration is not valid. */
export function registerTools(
  server: McpServer,
  backend: LightningBackend,
  config: Config,
  options: ToolsOptions = {},
): { close: () => void } {
  const guard = new SpendingGuard(
    config.maxSendSats,
    config.dailyBudgetSats,
    options.ledger,
  );
  const allowlist = new Allowlist(config.allowedRecipients);
  const approver = new Approver(
    server.server,
    options.openUrl,
    options.approvalWaitMs,
  );
  const reconcile = (): Promise<void> =>
    guard.reconcile((hashes) => backend.getPaymentOutcomes(hashes));

  const maxFeeFor = (amountSats: number): number =>
    Math.max(1, Math.ceil((amountSats * config.maxFeePercent) / 100));

  /** Throws if the limits rule this payment out. Reserves nothing. */
  const checkLimits = async (
    recipient: Recipient,
    amountSats: number,
  ): Promise<void> => {
    allowlist.check(recipient);
    const maxFeeSats = maxFeeFor(amountSats);
    try {
      guard.check(amountSats, maxFeeSats);
    } catch (err) {
      if (!(err instanceof BudgetExceededError)) throw err;
      // Payments that turned out to have failed may free enough budget
      await reconcile();
      guard.check(amountSats, maxFeeSats);
    }
  };

  /** Throws unless a person approves, if the amount calls for it. */
  const requireApproval = async (
    req: Parameters<Approver["ask"]>[0],
    signal: AbortSignal,
    startedAt: number,
  ): Promise<void> => {
    if (
      config.confirmAboveSats == null ||
      req.amountSats <= config.confirmAboveSats
    ) {
      return;
    }
    switch (await approver.ask(req, signal, Date.now() - startedAt)) {
      case "approved":
        return;
      case "declined":
        throw new Error(
          "The user DECLINED this payment; nothing was paid. Do not try " +
            "it again, nor split it into smaller payments, unless they " +
            "ask you to.",
        );
      case "waiting":
        throw new Error(
          `Nothing was paid yet: payments above ${config.confirmAboveSats} ` +
            "sats need the user's approval, on a page opened in their " +
            "browser. Ask them to answer it, then call " +
            "this tool again with the same arguments.",
        );
      case "unanswered":
        throw new Error(
          "Nothing was paid: the user did not answer the approval request.",
        );
    }
  };

  /**
   * The single path through which money leaves: check the limits, ask for
   * approval, reserve budget, pay, then settle the reservation according
   * to what really happened.
   */
  const payGuarded = async (opts: {
    bolt11: string;
    decoded: DecodedInvoice;
    amountSats: number;
    /** Only for zero-amount invoices. */
    setAmount?: boolean;
    recipient: Recipient;
    /** Shown when asking for approval. Default: the invoice's own. */
    description?: string;
    /** Same key = same payment, as far as an approval is concerned: it has
     *  to cover everything that the user is asked to approve. */
    approvalKey: string;
    signal: AbortSignal;
    /** When the tool was called. */
    startedAt: number;
  }): Promise<PaymentResult> => {
    const { amountSats, decoded, signal } = opts;
    const { paymentHash } = decoded;
    const maxFeeSats = maxFeeFor(amountSats);
    await checkLimits(opts.recipient, amountSats);
    await requireApproval(
      {
        key: opts.approvalKey,
        amountSats,
        maxFeeSats,
        recipient: describeRecipient(opts.recipient),
        description: opts.description || decoded.description,
      },
      signal,
      opts.startedAt,
    );
    // Nobody is waiting for the result any more: don't pay behind their back
    if (signal.aborted) throw new Error("Cancelled; nothing was paid.");

    const reservation = guard.reserve(amountSats, maxFeeSats, paymentHash);
    let result: PaymentResult;
    try {
      result = await backend.payInvoice({
        bolt11: opts.bolt11,
        amountSats: opts.setAmount ? amountSats : undefined,
        maxFeeSats,
        waitMs: paymentWaitMs(opts.startedAt),
      });
    } catch (err) {
      if (err instanceof PaymentFailedError) {
        reservation.release();
        throw err;
      }
      // The money may be gone or still leave: keep the budget reserved.
      throw new Error(
        `${messageOf(err)}. The outcome of this payment is UNKNOWN: it may ` +
          "still complete, so do NOT pay again. Check list_transactions " +
          `for payment_hash ${paymentHash}: retry only if its state is ` +
          '"failed" (not being listed is no proof of failure). ' +
          `${amountSats + maxFeeSats} sats stay reserved in the 24h budget ` +
          "until the wallet reports the payment as failed.",
      );
    }
    reservation.commit(amountSats + result.feeSats);
    return result;
  };

  server.registerTool(
    "get_balance",
    {
      title: "Get wallet balance",
      description:
        "Get the current spendable Lightning wallet balance in satoshis, " +
        "plus the spending limits and what was spent in the last 24 hours.",
      inputSchema: {},
    },
    async () => {
      try {
        const balance = await backend.getBalance();
        await reconcile();
        const limits = {
          maxSendSats: config.maxSendSats,
          dailyBudgetSats: config.dailyBudgetSats || null,
          approvalNeededAboveSats: config.confirmAboveSats ?? null,
          allowedRecipients: config.allowedRecipients.length
            ? config.allowedRecipients
            : null,
        };
        try {
          return ok({
            ...balance,
            backend: backend.name,
            limits: {
              ...limits,
              spentLast24hSats: guard.spentLast24h(),
              ofWhichPendingSats: guard.pendingSats(),
            },
          });
        } catch (err) {
          // An unusable ledger blocks payments, not looking at the balance
          return ok({
            ...balance,
            backend: backend.name,
            limits,
            warning: messageOf(err),
          });
        }
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "create_invoice",
    {
      title: "Create Lightning invoice",
      description:
        "Create a BOLT11 Lightning invoice to RECEIVE bitcoin. Returns the " +
        "invoice string to give to the payer and a payment_hash to check " +
        "the payment status later with lookup_invoice.",
      inputSchema: {
        amount_sats: z
          .number()
          .int()
          .positive()
          .describe("Amount to request, in satoshis"),
        description: z
          .string()
          .max(639)
          .optional()
          .describe("Short memo shown to the payer"),
        expiry_seconds: z
          .number()
          .int()
          .positive()
          .max(31536000)
          .optional()
          .describe("Invoice validity in seconds (default 3600)"),
      },
    },
    async ({ amount_sats, description, expiry_seconds }) => {
      try {
        const invoice = await backend.createInvoice({
          amountSats: amount_sats,
          description,
          expirySeconds: expiry_seconds ?? config.defaultInvoiceExpiry,
        });
        return ok(invoice);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "pay_invoice",
    {
      title: "Pay Lightning invoice",
      description:
        "Pay a BOLT11 Lightning invoice (SENDS real bitcoin — subject to " +
        "the configured per-payment and daily spending limits). For " +
        "zero-amount invoices you must pass amount_sats. Returns the " +
        "payment preimage as proof of payment.",
      inputSchema: {
        bolt11: z
          .string()
          .min(20)
          .describe("The BOLT11 invoice string (starts with lnbc/lntbs...)"),
        amount_sats: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Amount in sats — required only for zero-amount invoices",
          ),
      },
    },
    async ({ bolt11, amount_sats }, { signal }) => {
      const startedAt = Date.now();
      try {
        const invoice = bolt11.trim();
        const decoded = decodeBolt11(invoice);
        if (decoded.expired) {
          return fail(new Error("This invoice has expired."));
        }
        const amount = decoded.amountSats ?? amount_sats;
        if (amount == null) {
          return fail(
            new Error(
              "This is a zero-amount invoice: pass amount_sats explicitly.",
            ),
          );
        }
        if (
          decoded.amountSats != null &&
          amount_sats != null &&
          amount_sats !== decoded.amountSats
        ) {
          return fail(
            new Error(
              `Invoice amount is ${decoded.amountSats} sats but ` +
                `amount_sats=${amount_sats} was passed. Omit amount_sats ` +
                "for invoices that already specify an amount.",
            ),
          );
        }
        return ok(
          await payGuarded({
            bolt11: invoice,
            decoded,
            amountSats: amount,
            setAmount: decoded.amountSats == null,
            recipient: { kind: "invoice", nodeKey: decoded.destination },
            // Not just the hash: that can be the same in another invoice
            approvalKey: `${invoice} ${amount}`,
            signal,
            startedAt,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "pay_lightning_address",
    {
      title: "Pay a Lightning address",
      description:
        "Send bitcoin to a Lightning address like user@getalby.com " +
        "(SENDS real bitcoin — subject to the configured spending limits). " +
        "Resolves the address via LNURL-pay, fetches an invoice for the " +
        "amount, verifies it, and pays it.",
      inputSchema: {
        address: z
          .string()
          .describe("Lightning address, e.g. satoshi@walletofsatoshi.com"),
        amount_sats: z
          .number()
          .int()
          .positive()
          .describe("Amount to send, in satoshis"),
        comment: z
          .string()
          .max(255)
          .optional()
          .describe("Optional comment for the recipient (if supported)"),
      },
    },
    async ({ address, amount_sats, comment }, { signal }) => {
      const startedAt = Date.now();
      try {
        const recipient: Recipient = { kind: "address", address };
        // Refuse early, before contacting anyone
        await checkLimits(recipient, amount_sats);
        const resolved = await resolveLightningAddress(
          address,
          amount_sats,
          comment,
        );
        // Never trust the remote server blindly: verify the invoice
        // actually asks for the amount we intend to send.
        const decoded = decodeBolt11(resolved.bolt11);
        if (decoded.amountMsat !== amount_sats * 1000) {
          throw new Error(
            `Refusing to pay: ${address} returned an invoice for ` +
              `${
                decoded.amountMsat != null
                  ? decoded.amountMsat / 1000
                  : "an unspecified amount of"
              } sats instead of the requested ${amount_sats} sats.`,
          );
        }
        const result = await payGuarded({
          bolt11: resolved.bolt11,
          decoded,
          amountSats: amount_sats,
          recipient,
          description: resolved.description,
          // Every call gets a new invoice: an approval must outlive it
          approvalKey: `${address.trim().toLowerCase()} ${amount_sats}`,
          signal,
          startedAt,
        });
        return ok({ ...result, address, description: resolved.description });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "decode_invoice",
    {
      title: "Decode Lightning invoice",
      description:
        "Decode a BOLT11 invoice locally (no payment is made). Use this " +
        "to inspect amount, description, destination node, expiry and " +
        "network before deciding to pay.",
      inputSchema: {
        bolt11: z.string().min(20).describe("The BOLT11 invoice string"),
      },
    },
    async ({ bolt11 }) => {
      try {
        return ok(decodeBolt11(bolt11));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "lookup_invoice",
    {
      title: "Check invoice status",
      description:
        "Check whether an invoice created earlier has been paid, using its " +
        "payment_hash (returned by create_invoice).",
      inputSchema: {
        payment_hash: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .describe("Hex-encoded payment hash of the invoice"),
      },
    },
    async ({ payment_hash }) => {
      try {
        return ok(await backend.lookupInvoice({ paymentHash: payment_hash }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "list_transactions",
    {
      title: "List recent transactions",
      description:
        "List recent incoming and outgoing Lightning transactions, newest " +
        'first. state is "settled", "pending" (may still complete) or ' +
        '"failed" (final).',
      inputSchema: {
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe("Maximum number of transactions to return (default 20)"),
      },
    },
    async ({ limit }) => {
      try {
        return ok(await backend.listTransactions({ limit }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ── L402 (Lightning HTTP 402) ──────────────────────────────────────
  const l402Tokens = new L402TokenStore();
  /** URLs being paid for right now, by another call. */
  const l402Paying = new Set<string>();

  const fetchL402 = async (
    url: URL,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
    authorization?: string,
  ) =>
    fetch(url, {
      method,
      headers: {
        ...headers,
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });

  const readBody = async (res: Response) => {
    const { text, truncated } = await readText(res, L402_MAX_BODY_CHARS);
    return {
      body: text,
      bodyTruncated: truncated,
      contentType: res.headers.get("content-type") ?? undefined,
    };
  };

  server.registerTool(
    "l402_fetch",
    {
      title: "Fetch an L402-protected resource",
      description:
        "Fetch a URL that may be behind an L402/LSAT Lightning paywall " +
        "(HTTP 402). Without max_sats this NEVER pays: it returns either " +
        "the resource or the price quote (amount, description, invoice) " +
        "from the 402 challenge. To authorize payment, call it again with " +
        "max_sats set to the maximum you accept to pay — the invoice is " +
        "then paid over Lightning (subject to the configured spending " +
        "limits), the preimage is verified, and the request is retried " +
        "with the L402 token. Tokens are cached per URL, also tried on " +
        "other URLs of the same origin, and reused automatically, so " +
        "already-paid resources are not paid twice.",
      inputSchema: {
        url: z.string().describe("The https URL to fetch"),
        method: z
          .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
          .optional()
          .describe("HTTP method (default GET)"),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe("Extra request headers (Authorization is managed)"),
        body: z
          .string()
          .optional()
          .describe("Request body for POST/PUT/PATCH"),
        max_sats: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Maximum sats you authorize paying for this resource. " +
              "Omit to get a price quote without paying.",
          ),
      },
    },
    async ({ url: rawUrl, method, headers, body, max_sats }, { signal }) => {
      const startedAt = Date.now();
      try {
        const url = validateL402Url(rawUrl);
        const verb = method ?? "GET";
        const extraHeaders = Object.fromEntries(
          Object.entries(headers ?? {}).filter(
            ([k]) => !["authorization", "host"].includes(k.toLowerCase()),
          ),
        );

        // 1. First attempt, reusing a cached token when we have one.
        let res: Response | undefined;
        let usedCachedToken = false;
        let unaccepted: L402Token | undefined;
        for (const token of l402Tokens.candidates(url)) {
          await res?.body?.cancel();
          const auth = buildL402Header(token, token.preimage);
          res = await fetchL402(url, verb, extraHeaders, body, auth);
          if (res.status !== 402) {
            usedCachedToken = true;
            token.accepted = true;
            break;
          }
          // Refused on another URL than its own: it just doesn't cover this
          // one, so keep it. Refused where it was bought: it has expired,
          // unless it has never been good for anything.
          if (token.url !== resourceKey(url)) continue;
          if (token.accepted) l402Tokens.delete(url);
          else unaccepted = token;
        }
        res ??= await fetchL402(url, verb, extraHeaders, body);

        if (res.status !== 402) {
          return ok({
            url: url.toString(),
            status: res.status,
            usedCachedToken,
            location: res.headers.get("location") ?? undefined,
            ...(await readBody(res)),
          });
        }

        // 2. Got a 402 — no cached token covers this URL.
        const wwwAuth = res.headers.get("www-authenticate") ?? "";
        const challenge = parseL402Challenge(wwwAuth);
        if (!challenge) {
          return ok({
            url: url.toString(),
            status: 402,
            note:
              "The server returned 402 without a parseable L402/LSAT " +
              "challenge in WWW-Authenticate.",
            wwwAuthenticate: wwwAuth || undefined,
            ...(await readBody(res)),
          });
        }

        const decoded = decodeBolt11(challenge.invoice);
        if (decoded.expired) {
          return fail(
            new Error("The invoice in the L402 challenge has expired."),
          );
        }
        if (decoded.amountSats == null || decoded.amountSats <= 0) {
          return fail(
            new Error(
              "Refusing L402 challenge: the invoice does not specify a " +
                "concrete amount.",
            ),
          );
        }
        const amount = decoded.amountSats;

        // 3. No spending authorization → return the quote, pay nothing.
        if (max_sats == null) {
          return ok({
            url: url.toString(),
            status: 402,
            paymentRequired: true,
            amountSats: amount,
            description: decoded.description || undefined,
            paymentHash: decoded.paymentHash,
            invoice: challenge.invoice,
            scheme: challenge.scheme,
            note:
              `This resource costs ${amount} sats. Call l402_fetch again ` +
              "with max_sats >= amountSats to pay and retrieve it.",
          });
        }
        if (amount > max_sats) {
          return fail(
            new Error(
              `The server asks for ${amount} sats but max_sats=${max_sats}. ` +
                "Not paying.",
            ),
          );
        }

        if (unaccepted) {
          return fail(
            new Error(
              `Not paying again: ${unaccepted.amountSats} sats were already ` +
                "paid for this URL, but the server has never accepted the " +
                "token. Tell the user. The token is kept and tried on every " +
                "call; l402_tokens with forget_origin gives it up.",
            ),
          );
        }

        // 4. Pay the invoice through the configured Lightning backend,
        //    under the same spending guard as every other payment.
        const key = resourceKey(url);
        if (l402Paying.has(key)) {
          return fail(
            new Error(
              "This URL is already being paid for by another call. Wait for " +
                "it to finish, then call l402_fetch again.",
            ),
          );
        }
        l402Paying.add(key);
        let payment: PaymentResult;
        try {
          payment = await payGuarded({
            bolt11: challenge.invoice,
            decoded,
            amountSats: amount,
            recipient: { kind: "l402", origin: url.origin },
            approvalKey: `${key} ${amount}`,
            signal,
            startedAt,
          });
        } finally {
          l402Paying.delete(key);
        }

        if (!verifyPreimage(payment.preimage, decoded.paymentHash)) {
          return fail(
            new Error(
              "Payment succeeded but the preimage does not match the " +
                "invoice payment hash — cannot build a valid L402 token. " +
                `preimage=${payment.preimage}`,
            ),
          );
        }

        // 5. Cache the token and retry the request.
        const token: L402Token = {
          url: key,
          scheme: challenge.scheme,
          macaroon: challenge.macaroon,
          preimage: payment.preimage,
          amountSats: amount,
          acquiredAt: Math.floor(Date.now() / 1000),
        };
        l402Tokens.set(token);
        const authHeader = buildL402Header(challenge, payment.preimage);
        try {
          res = await fetchL402(url, verb, extraHeaders, body, authHeader);
          if (res.status === 402) {
            await res.body?.cancel();
            throw new Error("the server still asks for payment");
          }
          token.accepted = true;
          return ok({
            url: url.toString(),
            status: res.status,
            paid: {
              amountSats: amount,
              feeSats: payment.feeSats,
              preimage: payment.preimage,
              paymentHash: decoded.paymentHash,
            },
            tokenCachedFor: key,
            location: res.headers.get("location") ?? undefined,
            ...(await readBody(res)),
          });
        } catch (err) {
          throw new Error(
            `The payment SUCCEEDED (${amount} sats + ${payment.feeSats} fee, ` +
              `payment_hash ${decoded.paymentHash}) but fetching the ` +
              `resource afterwards failed: ${messageOf(err)}. The token is ` +
              "cached: call l402_fetch again for the same URL, it will not " +
              "be charged twice.",
          );
        }
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "l402_tokens",
    {
      title: "List cached L402 tokens",
      description:
        "List the L402 tokens acquired in this session (URL, amount " +
        "paid, when). Pass forget_origin to drop all tokens of an origin " +
        "and force a new 402 challenge on the next fetch. No payment is " +
        "made.",
      inputSchema: {
        forget_origin: z
          .string()
          .optional()
          .describe(
            "Origin whose tokens are removed from the cache, " +
              'e.g. "https://api.example.com"',
          ),
      },
    },
    async ({ forget_origin }) => {
      try {
        let forgotten: string | undefined;
        if (forget_origin) {
          const origin = new URL(forget_origin).origin;
          forgotten = l402Tokens.deleteOrigin(origin) > 0 ? origin : undefined;
        }
        return ok({
          tokens: l402Tokens
            .list()
            .map(({ url, scheme, amountSats, acquiredAt }) => ({
              url,
              scheme,
              amountSats,
              acquiredAt,
            })),
          ...(forget_origin ? { forgotten: forgotten ?? null } : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  return { close: () => approver.close() };
}
