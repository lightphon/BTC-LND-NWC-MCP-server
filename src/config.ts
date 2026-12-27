/**
 * Configuration: env-driven settings and the backend factory.
 *
 * `Settings` is a plain object so the setup GUI can build backends from
 * form values and the server can build them from process.env with the
 * same code path.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { LightningBackend } from "./types.js";
import { NwcBackend } from "./backends/nwc.js";
import { LndBackend } from "./backends/lnd.js";
import { expandHome } from "./env.js";
import { splitRecipients } from "./recipients.js";

export interface Settings {
  backend: "nwc" | "lnd";
  nwcConnectionString?: string;
  lndRestUrl?: string;
  lndMacaroonHex?: string;
  lndMacaroonPath?: string;
  lndTlsCertPath?: string;
  lndSkipCertVerify?: boolean;
  maxSendSats: number;
  dailyBudgetSats: number;
  maxFeePercent: number;
  defaultInvoiceExpiry: number;
  /** A person must approve payments above this; undefined = never ask. */
  confirmAboveSats?: number;
  /** Who may be paid (see recipients.ts); empty = everyone. */
  allowedRecipients: string[];
}

export type Config = Settings;

const num = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number => {
  const raw = env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  }
  return n;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Settings {
  const backend = (env.LN_BACKEND ?? "nwc").toLowerCase();
  if (backend !== "nwc" && backend !== "lnd") {
    throw new Error(`LN_BACKEND must be "nwc" or "lnd", got "${backend}"`);
  }
  return {
    backend,
    nwcConnectionString: env.NWC_CONNECTION_STRING || undefined,
    lndRestUrl: env.LND_REST_URL || undefined,
    lndMacaroonHex: env.LND_MACAROON_HEX || undefined,
    lndMacaroonPath: env.LND_MACAROON_PATH || undefined,
    lndTlsCertPath: env.LND_TLS_CERT_PATH || undefined,
    lndSkipCertVerify:
      (env.LND_SKIP_CERT_VERIFY ?? "").toLowerCase() === "true",
    maxSendSats: num(env, "MAX_SEND_SATS", 10_000),
    dailyBudgetSats: num(env, "DAILY_BUDGET_SATS", 50_000),
    maxFeePercent: num(env, "MAX_FEE_PERCENT", 1),
    defaultInvoiceExpiry: num(env, "DEFAULT_INVOICE_EXPIRY", 3600),
    confirmAboveSats: env.CONFIRM_ABOVE_SATS?.trim()
      ? num(env, "CONFIRM_ABOVE_SATS", 0)
      : undefined,
    allowedRecipients: splitRecipients(env.ALLOWED_RECIPIENTS ?? ""),
  };
}

/**
 * Stable, non-reversible name of the wallet in use: the 24h budget belongs
 * to a wallet, not to a server process.
 */
export function walletId(s: Settings): string {
  let identity = (s.lndRestUrl ?? "").replace(/\/+$/, "");
  if (s.backend === "nwc") {
    // Only what identifies the connection: relays may change
    const url = new URL(
      (s.nwcConnectionString ?? "").replace(/^[^:]+:\/*/, "http://"),
    );
    identity = `${url.host}:${url.searchParams.get("secret")}`;
  }
  return createHash("sha256")
    .update(`${s.backend}:${identity}`)
    .digest("hex")
    .slice(0, 32);
}

export function createBackend(settings: Settings): LightningBackend {
  switch (settings.backend) {
    case "nwc": {
      if (!settings.nwcConnectionString) {
        throw new Error(
          "The NWC backend requires NWC_CONNECTION_STRING " +
            "(a nostr+walletconnect:// URL from your wallet)",
        );
      }
      return new NwcBackend(settings.nwcConnectionString);
    }
    case "lnd": {
      let macaroonHex = settings.lndMacaroonHex ?? "";
      if (!macaroonHex && settings.lndMacaroonPath) {
        macaroonHex = readFileSync(
          expandHome(settings.lndMacaroonPath),
        ).toString("hex");
      }
      if (!settings.lndRestUrl || !macaroonHex) {
        throw new Error(
          "The LND backend requires LND_REST_URL and LND_MACAROON_HEX " +
            "(or LND_MACAROON_PATH)",
        );
      }
      return new LndBackend({
        restUrl: settings.lndRestUrl,
        macaroonHex,
        tlsCertPath: settings.lndTlsCertPath
          ? expandHome(settings.lndTlsCertPath)
          : undefined,
        skipCertVerify: settings.lndSkipCertVerify ?? false,
      });
    }
  }
}
