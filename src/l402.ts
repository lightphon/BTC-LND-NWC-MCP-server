/**
 * L402 (formerly LSAT) — Lightning HTTP 402 payment protocol, client side.
 *
 * Flow:
 *   1. Client requests a paid resource and receives HTTP 402 with a
 *      `WWW-Authenticate: L402 macaroon="...", invoice="lnbc..."` header.
 *   2. Client pays the BOLT11 invoice over Lightning and obtains the
 *      payment preimage (proof of payment).
 *   3. Client retries the request with
 *      `Authorization: L402 <macaroon>:<preimage-hex>` and gets the
 *      resource.
 *
 * Everything here is backend-agnostic: paying the invoice goes through the
 * regular LightningBackend interface, so L402 works identically over a
 * direct LND connection or any NWC wallet. No extra dependencies.
 *
 * Spec: https://github.com/lightninglabs/L402
 */
import { createHash } from "node:crypto";

export interface L402Challenge {
  /** Auth scheme announced by the server: "L402" or legacy "LSAT". */
  scheme: string;
  /** Base64-encoded macaroon from the challenge. */
  macaroon: string;
  /** BOLT11 invoice to pay. */
  invoice: string;
}

/**
 * Parse a WWW-Authenticate header into an L402 challenge.
 *
 * Accepts both the modern `L402` scheme and the legacy `LSAT` scheme,
 * with quoted or unquoted parameter values, in any order. Returns null
 * if the header does not contain an L402/LSAT challenge (e.g. Basic,
 * Bearer, or a malformed challenge).
 */
export function parseL402Challenge(header: string): L402Challenge | null {
  const match = /(?:^|,)\s*(L402|LSAT)\s+([^]*)/i.exec(header);
  if (!match) return null;
  const scheme = match[1].toUpperCase();
  const params = match[2];

  const values: Record<string, string> = {};
  const paramRe = /([a-zA-Z0-9_]+)\s*=\s*(?:"([^"]*)"|([^",\s]+))/g;
  for (let m = paramRe.exec(params); m; m = paramRe.exec(params)) {
    values[m[1].toLowerCase()] = m[2] ?? m[3];
  }

  const macaroon = values.macaroon ?? values.token;
  const invoice = values.invoice;
  if (!macaroon || !invoice) return null;
  return { scheme, macaroon, invoice };
}

/**
 * Build the Authorization header value for a paid challenge:
 * `L402 <macaroon>:<preimage-hex>` (or `LSAT ...` for legacy servers).
 */
export function buildL402Header(
  challenge: Pick<L402Challenge, "scheme" | "macaroon">,
  preimageHex: string,
): string {
  return `${challenge.scheme} ${challenge.macaroon}:${preimageHex}`;
}

/**
 * Verify that a payment preimage matches an invoice's payment hash
 * (payment_hash = sha256(preimage)). This proves the payment we made is
 * actually the one the server asked for.
 */
export function verifyPreimage(
  preimageHex: string,
  paymentHashHex: string,
): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(preimageHex)) return false;
  const hash = createHash("sha256")
    .update(Buffer.from(preimageHex, "hex"))
    .digest("hex");
  return hash === paymentHashHex.toLowerCase();
}

export interface L402Token {
  /** URL the token was paid for (without fragment). */
  url: string;
  scheme: string;
  macaroon: string;
  preimage: string;
  /** What we paid for this token, in sats (excluding fees). */
  amountSats: number;
  /** Unix timestamp (seconds) when the token was acquired. */
  acquiredAt: number;
  /** Whether the server has ever honored it. */
  accepted?: boolean;
}

/** Cache key of a URL: everything the server sees, i.e. no fragment. */
export const resourceKey = (url: URL): string =>
  url.origin + url.pathname + url.search;

/**
 * In-memory cache of paid L402 tokens, one per URL, so repeat requests
 * reuse the token instead of paying again.
 *
 * Whether a token also covers other URLs of the same origin is up to the
 * server (it is encoded in the macaroon), so those tokens are offered as
 * candidates too. A 402 on a different URL only means "not valid here":
 * it must never discard a token that was paid for something else.
 * The cache resets when the server restarts.
 */
export class L402TokenStore {
  private tokens = new Map<string, L402Token>();

  set(token: L402Token): void {
    this.tokens.delete(token.url); // re-insert, so the newest comes last
    this.tokens.set(token.url, token);
  }

  /** Forget the token paid for exactly this URL. */
  delete(url: URL): boolean {
    return this.tokens.delete(resourceKey(url));
  }

  /** Forget every token of an origin; returns how many were dropped. */
  deleteOrigin(origin: string): number {
    const urls = [...this.tokens.keys()].filter(
      (u) => new URL(u).origin === origin,
    );
    for (const u of urls) this.tokens.delete(u);
    return urls.length;
  }

  list(): L402Token[] {
    return [...this.tokens.values()];
  }

  /**
   * Tokens worth trying for a URL, best first: the one paid for that very
   * URL, then same path, then the rest of the origin, newest first.
   */
  candidates(url: URL, limit = 5): L402Token[] {
    const key = resourceKey(url);
    const rank = (t: L402Token): number =>
      t.url === key ? 0 : new URL(t.url).pathname === url.pathname ? 1 : 2;
    return this.list()
      .filter((t) => new URL(t.url).origin === url.origin)
      .reverse()
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, limit);
  }
}
