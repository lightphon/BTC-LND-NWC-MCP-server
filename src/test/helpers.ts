/**
 * Shared test doubles: a BOLT11 invoice factory, a fake LND REST server
 * and an in-memory MCP client. No real network, no real money.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ElicitRequestSchema,
  type ElicitRequest,
  type ElicitResult,
} from "@modelcontextprotocol/sdk/types.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { Settings } from "../config.js";
import type { LightningBackend } from "../types.js";
import { registerTools, type ToolsOptions } from "../tools.js";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** Big-endian base32 digits of a number. */
const digits = (n: number, length: number): number[] =>
  Array.from(
    { length },
    (_, i) => Math.floor(n / 32 ** (length - 1 - i)) % 32,
  );

function toWords(bytes: Uint8Array): number[] {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

function bech32(hrp: string, words: number[]): string {
  const polymod = (values: number[]): number => {
    const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      gen.forEach((g, i) => {
        if ((top >> i) & 1) chk ^= g;
      });
    }
    return chk;
  };
  const codes = [...hrp].map((c) => c.charCodeAt(0));
  const expanded = [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31)];
  const mod = polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

export interface TestInvoice {
  bolt11: string;
  preimage: string;
  hash: string;
  msat: number;
}

/** The node that signs test invoices, unless told otherwise. */
export const NODE = secp256k1.keygen(new Uint8Array(48).fill(7));
export const NODE_KEY = Buffer.from(NODE.publicKey).toString("hex");

/**
 * A valid, unexpired invoice.
 * @param claims writes this public key into the invoice as the payee
 */
export function makeInvoice(
  msat: number,
  { secretKey = NODE.secretKey, claims = undefined as Uint8Array | undefined } = {},
): TestInvoice {
  const preimage = randomBytes(32);
  const hash = createHash("sha256").update(preimage).digest();
  const tag = (name: string, words: number[]): number[] => [
    CHARSET.indexOf(name),
    ...digits(words.length, 2),
    ...words,
  ];
  const words = [
    ...digits(Math.floor(Date.now() / 1000), 7),
    ...tag("p", toWords(hash)),
    ...tag("d", toWords(Buffer.from("test"))),
    ...(claims ? tag("n", toWords(claims)) : []),
  ];
  const hrp = `lnbc${msat * 10}p`;
  const bits = words.map((w) => w.toString(2).padStart(5, "0")).join("");
  const data = bits.match(/.{1,8}/g)!.map((b) => parseInt(b.padEnd(8, "0"), 2));
  const [recovery, ...compact] = secp256k1.sign(
    Uint8Array.from([...Buffer.from(hrp), ...data]),
    secretKey,
    { format: "recovered" },
  );
  words.push(...toWords(Uint8Array.from([...compact, recovery])));
  return {
    bolt11: bech32(hrp, words),
    preimage: preimage.toString("hex"),
    hash: hash.toString("hex"),
    msat,
  };
}

export async function listen(
  handler: RequestListener,
): Promise<{ url: string; close: () => void }> {
  const server: Server = createServer(handler);
  const sockets = new Set<Socket>();
  server.on("connection", (s) => sockets.add(s));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      sockets.forEach((s) => s.destroy());
      server.close();
    },
  };
}

/** What the fake LND does with the next payments. */
export type LndMode =
  | "succeed"
  | "fail" // terminal FAILED
  | "reject" // refused before starting, e.g. "invoice expired"
  | "in-flight" // stream ends without a terminal state
  | "cut" // connection lost with the payment in flight
  | "hold"; // stream stays open, like a hold invoice

export class FakeLnd {
  mode: LndMode = "succeed";
  /** Invoices it would accept, by bolt11. */
  invoices = new Map<string, TestInvoice>();
  /** payment_request of every payment attempt, verbatim. */
  attempts: string[] = [];
  /** Payments it reports when asked, status by payment hash. */
  history = new Map<string, string>();
  url = "";
  close: () => void = () => undefined;

  async start(): Promise<this> {
    Object.assign(
      this,
      await listen((req, res) => {
        let body = "";
        req.on("data", (d: Buffer) => (body += d.toString()));
        req.on("end", () => {
          if (req.url?.startsWith("/v1/balance")) {
            return res.end('{"local_balance":{"sat":"1000000"}}');
          }
          if (req.url?.startsWith("/v1/payments")) {
            const payments = [...this.history].map(([payment_hash, status]) => ({
              payment_hash,
              status,
              value_sat: "0",
              fee_sat: "3",
              creation_date: "0",
            }));
            return res.end(JSON.stringify({ payments }));
          }
          const pr = (JSON.parse(body) as { payment_request: string })
            .payment_request;
          this.attempts.push(pr);
          const line = (status: string): string => {
            const inv = this.invoices.get(pr);
            return (
              JSON.stringify({
                result: {
                  status,
                  payment_hash: inv?.hash,
                  payment_preimage: inv?.preimage,
                  value_sat: String(Math.floor((inv?.msat ?? 0) / 1000)),
                  fee_sat: "0",
                  fee_msat: "0",
                },
              }) + "\n"
            );
          };
          switch (this.mode) {
            case "succeed":
              return res.end(line("IN_FLIGHT") + line("SUCCEEDED"));
            case "fail":
              return res.end(line("IN_FLIGHT") + line("FAILED"));
            case "reject":
              res.writeHead(500);
              return res.end('{"error":{"code":2,"message":"invoice expired"}}');
            case "in-flight":
              return res.end(line("IN_FLIGHT"));
            case "cut":
              res.write(line("IN_FLIGHT"));
              return setTimeout(() => res.socket?.destroy(), 20);
            case "hold":
              return res.write(line("IN_FLIGHT"));
          }
        });
      }),
    );
    return this;
  }

  invoice(msat: number): TestInvoice {
    const inv = makeInvoice(msat);
    this.invoices.set(inv.bolt11, inv);
    return inv;
  }
}

export const LIMITS: Settings = {
  backend: "lnd",
  maxSendSats: 10_000,
  dailyBudgetSats: 5_000,
  maxFeePercent: 1,
  defaultInvoiceExpiry: 3600,
  allowedRecipients: [],
};

export interface ToolResult {
  isError: boolean;
  text: string;
  /** Parsed payload of a successful call. */
  data: Record<string, any>;
}

/** Connect an MCP client to the tools, backed by `backend`. */
export async function connectTools(
  backend: LightningBackend,
  limits: Partial<Settings> = {},
  options: ToolsOptions & {
    /** Makes the client support elicitation, answered by this function. */
    elicit?: (params: ElicitRequest["params"]) => Promise<ElicitResult>;
  } = {},
) {
  const server = new McpServer({ name: "test", version: "0" });
  const tools = registerTools(
    server,
    backend,
    { ...LIMITS, ...limits },
    options,
  );
  const { elicit } = options;
  const client = new Client(
    { name: "test", version: "0" },
    { capabilities: elicit ? { elicitation: {} } : {} },
  );
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, (r) => elicit(r.params));
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);

  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<ToolResult> => {
    const res = await client.callTool({ name, arguments: args }, undefined, {
      signal,
    });
    const text = (res.content as { text: string }[])[0].text;
    const isError = Boolean(res.isError);
    return { isError, text, data: isError ? {} : JSON.parse(text) };
  };
  return {
    call,
    spent: async (): Promise<number> =>
      (await call("get_balance")).data.limits.spentLast24hSats,
    /** What the server does when the client goes away. */
    closeTools: tools.close,
  };
}
