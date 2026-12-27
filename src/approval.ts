/**
 * Human approval of payments above CONFIRM_ABOVE_SATS.
 *
 * The question must reach the person without passing through the agent,
 * which could otherwise just claim that they agreed:
 *  - through the MCP client, if it supports form elicitation;
 *  - otherwise on a page served on localhost and opened in the browser.
 *    Its address contains a random token that the agent never gets to see.
 *
 * Anything but an explicit "yes" means that nothing is paid.
 */
import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { openBrowser } from "./setup/browser.js";

export interface ApprovalRequest {
  /** Identifies the payment, so that a repeated call finds its answer. */
  key: string;
  amountSats: number;
  maxFeeSats: number;
  /** Who gets the money. */
  recipient: string;
  /** Text supplied by the recipient: untrusted. */
  description?: string;
}

/** "waiting": not answered yet, calling again picks up the answer. */
export type Answer = "approved" | "declined" | "unanswered" | "waiting";

const ELICITATION_TIMEOUT_MS = 5 * 60 * 1000;
/** Per call; leaves time to pay before clients give up on a tool (60s). */
const BROWSER_WAIT_MS = 40 * 1000;
/** How long a page can be answered, and the answer be used. */
const BROWSER_TTL_MS = 10 * 60 * 1000;

/** One line of plain text: no control or invisible characters, no essays. */
export function cleanText(text: string, max = 200): string {
  const line = text
    .replace(/[\p{C}\p{Z}]+/gu, " ")
    .trim();
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : line;
}

export class Approver {
  private readonly browser: BrowserApprovals;
  private readonly closing = new AbortController();

  constructor(
    private readonly server: Server,
    openUrl?: (url: string) => void,
    browserWaitMs?: number,
  ) {
    this.browser = new BrowserApprovals(openUrl, browserWaitMs);
  }

  /** @param elapsedMs how much of its time the call has used already */
  ask(
    req: ApprovalRequest,
    signal: AbortSignal,
    elapsedMs = 0,
  ): Promise<Answer> {
    return this.server.getClientCapabilities()?.elicitation?.form
      ? this.askClient(req, signal)
      : this.browser.ask(req, signal, elapsedMs);
  }

  private async askClient(
    req: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<Answer> {
    const description = cleanText(req.description ?? "");
    try {
      const res = await this.server.elicitInput(
        {
          message:
            `Pay ${req.amountSats} sats (plus up to ${req.maxFeeSats} sats ` +
            `of fees) to ${cleanText(req.recipient)}?` +
            (description
              ? `\nDescription written by the recipient: "${description}"`
              : ""),
          requestedSchema: {
            type: "object",
            // Not "required": clients may omit a box that isn't ticked.
            properties: {
              approve: {
                type: "boolean",
                title: `Yes, pay ${req.amountSats} sats`,
                default: false,
              },
            },
          },
        },
        {
          signal: AbortSignal.any([signal, this.closing.signal]),
          timeout: ELICITATION_TIMEOUT_MS,
        },
      );
      if (res.action === "cancel") return "unanswered";
      return res.action === "accept" && res.content?.approve === true
        ? "approved"
        : "declined";
    } catch (err) {
      console.error(
        "[btc-mcp-srv] approval request not answered:",
        err instanceof Error ? err.message : err,
      );
      return "unanswered";
    }
  }

  /** Give up on open questions; the calls waiting for them don't pay. */
  close(): void {
    this.closing.abort();
    this.browser.close();
  }
}

interface Entry {
  token: string;
  req: ApprovalRequest;
  expiresAt: number;
  answer?: "approved" | "declined";
  /** Resolves when answered or closed. */
  done: Promise<void>;
  finish: () => void;
}

class BrowserApprovals {
  private readonly entries = new Map<string, Entry>(); // by key
  private http?: Promise<{ server: HttpServer; host: string }>;

  constructor(
    private readonly openUrl: (url: string) => void = openBrowser,
    private readonly waitMs = BROWSER_WAIT_MS,
  ) {}

  async ask(
    req: ApprovalRequest,
    signal: AbortSignal,
    elapsedMs: number,
  ): Promise<Answer> {
    const entry = this.find(req.key) ?? (await this.create(req));

    let timer: NodeJS.Timeout | undefined;
    let stop: () => void = () => undefined;
    await Promise.race([
      entry.done,
      new Promise<void>((resolve) => {
        stop = resolve;
        timer = setTimeout(resolve, Math.max(0, this.waitMs - elapsedMs));
        signal.addEventListener("abort", stop);
      }),
    ]);
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);

    // Leave the answer for the next call if this one has been cancelled
    if (signal.aborted) return "unanswered";
    if (!entry.answer) {
      return this.entries.get(req.key) === entry ? "waiting" : "unanswered";
    }
    // One approval is good for one payment: whoever takes it, uses it up.
    if (this.entries.get(req.key) !== entry) return "unanswered";
    this.entries.delete(req.key);
    return entry.answer;
  }

  private find(key: string): Entry | undefined {
    for (const [k, e] of this.entries) {
      if (e.expiresAt <= Date.now()) {
        this.entries.delete(k);
        e.finish();
      }
    }
    return this.entries.get(key);
  }

  private async create(req: ApprovalRequest): Promise<Entry> {
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const entry: Entry = {
      token: randomBytes(24).toString("base64url"),
      req,
      expiresAt: Date.now() + BROWSER_TTL_MS,
      done,
      finish,
    };
    this.entries.set(req.key, entry);
    const { host } = await this.listen();
    this.openUrl(`http://${host}/${entry.token}`);
    return entry;
  }

  private listen(): Promise<{ server: HttpServer; host: string }> {
    this.http ??= new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res));
      server.once("error", (err) => {
        this.http = undefined;
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        resolve({ server, host: `127.0.0.1:${port}` });
      });
      server.unref(); // never keeps the process alive
    });
    return this.http;
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const page = (status: number, body: string): void => {
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        // No scripts, and no other site may frame the buttons
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; " +
          "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        Connection: "close",
      });
      res.end(renderPage(body));
    };
    const host = (await this.http)?.host;
    const site = req.headers["sec-fetch-site"];
    if (
      req.headers.host !== host || // DNS rebinding
      (req.method === "POST" && site && site !== "same-origin")
    ) {
      return page(403, "<h1>Request denied</h1>");
    }
    this.find(""); // drop expired entries
    const token = (req.url ?? "").slice(1);
    const entry = [...this.entries.values()].find((e) => e.token === token);
    if (!entry || entry.answer) {
      return page(
        entry ? 200 : 404,
        entry
          ? "<h1>Already answered</h1>"
          : "<h1>This request is no longer open</h1>" +
              "<p>It was already used or has expired.</p>",
      );
    }
    if (req.method !== "POST") return page(200, questionHtml(entry.req));

    let body = "";
    for await (const chunk of req) {
      body += String(chunk);
      if (body.length > 1_000) break;
    }
    // The wait above may have outlasted another answer
    const decision = new URLSearchParams(body).get("decision");
    if (entry.answer || (decision !== "approve" && decision !== "decline")) {
      return page(400, "<h1>Nothing changed</h1>");
    }
    entry.answer = decision === "approve" ? "approved" : "declined";
    entry.finish();
    page(
      200,
      entry.answer === "approved"
        ? "<h1>Approved</h1><p>You can close this tab. If your agent has " +
            "stopped waiting, tell it to try the payment again.</p>"
        : "<h1>Declined</h1><p>Nothing is paid. You can close this tab.</p>",
    );
  }

  close(): void {
    const open = [...this.entries.values()];
    this.entries.clear();
    open.forEach((e) => e.finish());
    void this.http?.then(({ server }) => server.close());
    this.http = undefined;
  }
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function questionHtml(req: ApprovalRequest): string {
  const row = (name: string, value: string): string =>
    `<dt>${name}</dt><dd>${escapeHtml(value)}</dd>`;
  const description = cleanText(req.description ?? "");
  return (
    "<h1>Approve this payment?</h1>" +
    `<p class="amount">${req.amountSats.toLocaleString("en-US")} sats</p><dl>` +
    row("To", cleanText(req.recipient)) +
    row("Routing fee", `up to ${req.maxFeeSats.toLocaleString("en-US")} sats`) +
    (description ? row("Description, written by the recipient", description) : "") +
    '</dl><form method="post">' +
    '<button name="decision" value="decline">Decline</button>' +
    '<button name="decision" value="approve" class="yes">Approve</button>' +
    "</form><p>Your AI agent wants to send this from your Lightning wallet. " +
    "Nothing is paid unless you approve.</p>"
  );
}

const renderPage = (body: string): string => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>btc-mcp-srv: payment approval</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem;
         margin: 12vh auto; padding: 0 1.25rem; }
  h1 { font-size: 1.35rem; }
  .amount { font-size: 2.25rem; font-weight: 700; margin: .5rem 0 1rem; }
  dt { opacity: .75; font-size: .875rem; }
  dd { margin: 0 0 .75rem; overflow-wrap: anywhere; }
  form { display: flex; gap: .75rem; margin: 1.5rem 0; }
  button { font: inherit; padding: .7rem 1.5rem; border-radius: .5rem;
           border: 1px solid currentColor; background: none; color: inherit;
           cursor: pointer; }
  .yes { background: #1d6f42; border-color: #1d6f42; color: #fff; }
</style></head><body>${body}</body></html>`;
