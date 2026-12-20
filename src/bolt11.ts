/**
 * Local BOLT11 decoding — no network, no backend needed.
 */
import { decode } from "light-bolt11-decoder";

export interface DecodedInvoice {
  paymentHash: string;
  /**
   * Amount in sats, rounded UP so that sub-satoshi amounts are never
   * under-counted by spending limits; null for zero-amount ("any amount")
   * invoices.
   */
  amountSats: number | null;
  /** Exact amount in millisatoshis; null for zero-amount invoices. */
  amountMsat: number | null;
  description: string;
  /** Unix timestamp (seconds) when the invoice was created. */
  createdAt: number;
  /** Unix timestamp (seconds) when the invoice expires. */
  expiresAt: number;
  expired: boolean;
  network: string;
}

type Section = { name: string; value?: unknown; letters?: string };

export function decodeBolt11(bolt11: string): DecodedInvoice {
  const decoded = decode(bolt11.trim()) as {
    sections: Section[];
    expiry?: number;
  };
  const section = (name: string): Section | undefined =>
    decoded.sections.find((s) => s.name === name);

  const rawAmount = section("amount")?.value;
  const amountMsat = rawAmount != null ? Number(rawAmount) : null;
  const timestamp = Number(section("timestamp")?.value ?? 0);
  const expiry = Number(section("expiry")?.value ?? decoded.expiry ?? 3600);
  const expiresAt = timestamp + expiry;

  return {
    paymentHash: String(section("payment_hash")?.value ?? ""),
    amountSats: amountMsat != null ? Math.ceil(amountMsat / 1000) : null,
    amountMsat,
    description: String(section("description")?.value ?? ""),
    createdAt: timestamp,
    expiresAt,
    expired: Date.now() / 1000 > expiresAt,
    network:
      (section("coin_network")?.value as { bech32?: string } | undefined)
        ?.bech32 ?? "bc",
  };
}
