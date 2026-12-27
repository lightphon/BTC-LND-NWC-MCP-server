/**
 * Local BOLT11 decoding — no network, no backend needed.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { decode } from "light-bolt11-decoder";

export interface DecodedInvoice {
  paymentHash: string;
  /**
   * Public key (hex) of the node that receives the payment, proven by the
   * invoice signature; null if the signature is not valid.
   */
  destination: string | null;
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

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
/** Lengths in 5-bit words, see BOLT11. */
const SIGNATURE_WORDS = 104;
const CHECKSUM_WORDS = 6;
const TIMESTAMP_WORDS = 7;

/** 5-bit words → bytes; an incomplete last byte is padded or dropped. */
function wordsToBytes(words: number[], pad: boolean): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const w of words) {
    acc = ((acc << 5) | w) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (pad && bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return Uint8Array.from(out);
}

/** Content of the tagged field with this letter, if present. */
function taggedField(data: number[], letter: string): number[] | undefined {
  for (let i = TIMESTAMP_WORDS; i + 3 <= data.length; ) {
    const length = data[i + 1] * 32 + data[i + 2];
    if (CHARSET[data[i]] === letter) return data.slice(i + 3, i + 3 + length);
    i += 3 + length;
  }
  return undefined;
}

/**
 * The payee's public key. It is usually not written in the invoice but
 * recovered from the signature; if it is written there (field "n") the
 * signature has to match it, or anyone could claim to be anybody.
 */
function payeeOf(bolt11: string): string | null {
  const invoice = bolt11.toLowerCase();
  const split = invoice.lastIndexOf("1");
  const words = [...invoice.slice(split + 1, -CHECKSUM_WORDS)].map((c) =>
    CHARSET.indexOf(c),
  );
  const data = words.slice(0, -SIGNATURE_WORDS);
  const signature = wordsToBytes(words.slice(-SIGNATURE_WORDS), false);
  const compact = signature.slice(0, 64);
  const signed = Uint8Array.from([
    ...new TextEncoder().encode(invoice.slice(0, split)),
    ...wordsToBytes(data, true),
  ]);
  try {
    const n = taggedField(data, "n");
    if (n) {
      const key = wordsToBytes(n, false);
      return secp256k1.verify(compact, signed, key, { lowS: false })
        ? Buffer.from(key).toString("hex")
        : null;
    }
    const recoverable = Uint8Array.from([signature[64], ...compact]);
    return Buffer.from(
      secp256k1.recoverPublicKey(recoverable, signed),
    ).toString("hex");
  } catch {
    return null;
  }
}

export function decodeBolt11(bolt11: string): DecodedInvoice {
  const decoded = decode(bolt11.trim()) as {
    sections: Section[];
    expiry?: number;
  };
  const section = (name: string): Section | undefined =>
    decoded.sections.find((s) => s.name === name);

  const rawAmount = section("amount")?.value;
  // An amount written as 0 leaves it to the payer just like none at all
  const amountMsat = Number(rawAmount ?? 0) || null;
  const timestamp = Number(section("timestamp")?.value ?? 0);
  const expiry = Number(section("expiry")?.value ?? decoded.expiry ?? 3600);
  const expiresAt = timestamp + expiry;

  return {
    paymentHash: String(section("payment_hash")?.value ?? ""),
    destination: payeeOf(bolt11.trim()),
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
