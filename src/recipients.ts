/**
 * Allowlist of payment recipients (ALLOWED_RECIPIENTS).
 *
 * Each kind of payment is identified by the one thing that can be trusted
 * about it:
 *  - invoice: the payee's node key, proven by the invoice signature;
 *  - Lightning address: the address the agent asked to pay;
 *  - L402: the origin of the API, authenticated by HTTPS.
 */

export type Recipient =
  | { kind: "invoice"; nodeKey: string | null }
  | { kind: "address"; address: string }
  | { kind: "l402"; origin: string };

export function describeRecipient(r: Recipient): string {
  switch (r.kind) {
    case "invoice":
      return `node ${r.nodeKey ?? "unknown (invalid invoice signature)"}`;
    case "address":
      return r.address;
    case "l402":
      return r.origin;
  }
}

const NODE_KEY = /^0[23][0-9a-f]{64}$/;
/** "user@domain", or "@domain" for every address of a domain. */
const ADDRESS = /^[a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}$/;

/** One canonical allowlist entry. Throws if it is none of the known kinds. */
function parseEntry(raw: string): string {
  const entry = raw.toLowerCase();
  if (NODE_KEY.test(entry) || ADDRESS.test(entry)) return entry;
  if (/^https?:\/\//.test(entry) && URL.canParse(entry)) {
    const url = new URL(entry);
    if (url.pathname === "/" && !url.search && !url.hash && !url.username) {
      return url.origin;
    }
  }
  throw new Error(
    `ALLOWED_RECIPIENTS: "${raw}" is not valid. Use a Lightning address ` +
      "(bob@example.com), a whole domain (@example.com), a node public key " +
      "(66 hex characters) or an L402 site without path " +
      "(https://api.example.com).",
  );
}

/** Split a setting on commas, semicolons or whitespace. */
export const splitRecipients = (value: string): string[] =>
  value.split(/[\s,;]+/).filter(Boolean);

export class Allowlist {
  private readonly entries: Set<string>;

  /** An empty list allows everyone. Throws if an entry is not valid. */
  constructor(entries: string[] = []) {
    this.entries = new Set(entries.map(parseEntry));
  }

  private allows(r: Recipient): boolean {
    switch (r.kind) {
      case "invoice":
        return r.nodeKey != null && this.entries.has(r.nodeKey);
      case "address": {
        const address = r.address.trim().toLowerCase();
        return (
          this.entries.has(address) ||
          this.entries.has(address.slice(address.lastIndexOf("@")))
        );
      }
      case "l402":
        return this.entries.has(r.origin.toLowerCase());
    }
  }

  check(r: Recipient): void {
    if (this.entries.size === 0 || this.allows(r)) return;
    throw new Error(
      `Not paying: ${describeRecipient(r)} is not among the recipients ` +
        "that the user allows (ALLOWED_RECIPIENTS).",
    );
  }
}
