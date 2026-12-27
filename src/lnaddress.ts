/**
 * Lightning Address (LUD-16) resolution.
 *
 * user@domain.com → https://domain.com/.well-known/lnurlp/user
 * → LNURL-pay callback → BOLT11 invoice for the requested amount.
 */
import { readText } from "./http.js";

export interface LnAddressInvoice {
  bolt11: string;
  /** Metadata description from the LNURL-pay endpoint. */
  description: string;
  minSendableSats: number;
  maxSendableSats: number;
}

const ADDRESS_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

/** Providers do redirect (e.g. to www), but never through long chains. */
const MAX_REDIRECTS = 3;

/** Ample, even with a picture in the metadata. */
const MAX_RESPONSE_CHARS = 1_000_000;

/**
 * SSRF guard: the address comes from the agent, and callbacks and redirects
 * from a remote server. Never follow any of them onto plain HTTP, IP
 * literals, or local names.
 */
function assertPublicHttps(url: URL, what: string): void {
  if (url.protocol !== "https:") {
    throw new Error(`refusing non-HTTPS ${what}: ${url.protocol}//`);
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, ""); // "localhost."
  if (
    !host.includes(".") || // "localhost", "router", or an IPv6 literal
    /\.(local|localhost|internal|lan|home\.arpa)$/.test(host) ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(host) // IPv4 literal
  ) {
    throw new Error(`refusing suspicious ${what} host: ${host}`);
  }
}

async function getJson<T>(start: URL, what: string): Promise<T> {
  const signal = AbortSignal.timeout(15_000);
  let url = start;
  let label = what;
  for (let hop = 0; ; hop++) {
    assertPublicHttps(url, label);
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal,
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      if (hop >= MAX_REDIRECTS) {
        throw new Error(`too many redirects from ${start.hostname}`);
      }
      url = new URL(location, url);
      label = `${what} redirect`;
      continue;
    }
    if (!res.ok) {
      throw new Error(`${url} responded HTTP ${res.status}`);
    }
    const { text, truncated } = await readText(res, MAX_RESPONSE_CHARS);
    if (truncated) throw new Error(`${url} sent too much data`);
    return JSON.parse(text) as T;
  }
}

export async function resolveLightningAddress(
  address: string,
  amountSats: number,
  comment?: string,
): Promise<LnAddressInvoice> {
  // Lowercase by definition (LUD-16), and what the allowlist compares: "Bob"
  // must not reach a different account than "bob".
  const trimmed = address.trim().toLowerCase();
  if (!ADDRESS_RE.test(trimmed)) {
    throw new Error(
      `"${address}" is not a valid Lightning address (expected user@domain)`,
    );
  }
  const [user, domain] = trimmed.split("@");

  interface PayParams {
    tag?: string;
    callback?: string;
    minSendable?: number; // msats
    maxSendable?: number; // msats
    metadata?: string;
    commentAllowed?: number;
    reason?: string;
    status?: string;
  }
  const params = await getJson<PayParams>(
    new URL(
      `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`,
    ),
    "Lightning address",
  );
  if (params.status === "ERROR") {
    throw new Error(`LNURL error from ${domain}: ${params.reason}`);
  }
  if (params.tag !== "payRequest" || !params.callback) {
    throw new Error(`${domain} did not return a valid LNURL-pay response`);
  }

  const amountMsat = amountSats * 1000;
  const minSendable = params.minSendable ?? 1000;
  const maxSendable = params.maxSendable ?? Number.MAX_SAFE_INTEGER;
  if (amountMsat < minSendable || amountMsat > maxSendable) {
    throw new Error(
      `${trimmed} accepts between ${Math.ceil(minSendable / 1000)} and ` +
        `${Math.floor(maxSendable / 1000)} sats; requested ${amountSats}`,
    );
  }

  const cb = new URL(params.callback);
  cb.searchParams.set("amount", String(amountMsat));
  if (comment && (params.commentAllowed ?? 0) >= comment.length) {
    cb.searchParams.set("comment", comment);
  }

  interface CallbackRes {
    pr?: string;
    status?: string;
    reason?: string;
  }
  const invoiceRes = await getJson<CallbackRes>(
    cb,
    `LNURL callback from ${domain}`,
  );
  if (invoiceRes.status === "ERROR" || !invoiceRes.pr) {
    throw new Error(
      `LNURL callback error from ${domain}: ${
        invoiceRes.reason ?? "no invoice returned"
      }`,
    );
  }

  let description = "";
  try {
    const meta = JSON.parse(params.metadata ?? "[]") as [string, string][];
    description =
      meta.find(([k]) => k === "text/plain")?.[1] ?? "";
  } catch {
    /* metadata is best-effort */
  }

  return {
    bolt11: invoiceRes.pr,
    description,
    minSendableSats: Math.ceil(minSendable / 1000),
    maxSendableSats: Math.floor(maxSendable / 1000),
  };
}
