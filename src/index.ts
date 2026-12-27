#!/usr/bin/env node
/**
 * btc-mcp-srv — an MCP server that lets AI agents transact bitcoin over
 * the Lightning Network.
 *
 * Sponsored by LIGHTPHON.com
 *
 * Transport: stdio. All logging goes to stderr (stdout carries the MCP
 * protocol stream).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { join } from "node:path";
import { dataDir, loadDotEnv } from "./env.js";
import { loadConfig, createBackend, walletId } from "./config.js";
import { Ledger } from "./ledger.js";
import { keepStdoutClean, trackRequests } from "./lifecycle.js";
import { registerTools } from "./tools.js";

const log = (...args: unknown[]) => console.error("[btc-mcp-srv]", ...args);

/** Longest wait for running calls once the client has gone. */
const DRAIN_MS = 90_000;

async function main(): Promise<void> {
  keepStdoutClean();
  loadDotEnv();
  const config = loadConfig();
  const backend = createBackend(config);

  const server = new McpServer(
    {
      name: "btc-mcp-srv",
      version: "0.5.1",
    },
    {
      instructions:
        "Bitcoin Lightning wallet tools. Amounts are in satoshis " +
        "(1 BTC = 100,000,000 sats). pay_invoice, pay_lightning_address " +
        "and l402_fetch (with max_sats set) move real money and are " +
        "subject to configured spending limits; use decode_invoice first " +
        "to inspect an invoice before paying it. l402_fetch without " +
        "max_sats safely returns the price quote of an L402-paywalled " +
        "URL. The user may have limited whom you can pay, and may be " +
        "asked to approve larger payments: respect a refusal, never try " +
        "to work around it. Sponsored by LIGHTPHON.com.",
    },
  );

  // Without a budget there is nothing worth remembering
  const ledger = config.dailyBudgetSats
    ? new Ledger(join(dataDir(), "spending.db"), walletId(config))
    : new Ledger();
  const tools = registerTools(server, backend, config, { ledger });

  const shutdown = async (reason: string) => {
    log(`${reason}, shutting down`);
    try {
      tools.close();
      await backend.close();
      ledger.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("received SIGINT"));
  process.on("SIGTERM", () => void shutdown("received SIGTERM"));
  // A wallet reply that can't be decrypted makes the NWC library reject a
  // promise nobody can catch. By default that ends the process, possibly in
  // the middle of a payment; the call itself ends with its own timeout.
  process.on("unhandledRejection", (err) => log("unexpected error:", err));

  const transport = new StdioServerTransport();
  const idle = trackRequests(transport);
  // The client closing stdin is the normal way for a stdio server to end.
  // Without this an open relay connection would keep the process alive.
  process.stdin.once("end", () => {
    tools.close(); // nobody left to pay for: drop open approval requests
    void idle(DRAIN_MS).then(() => shutdown("client disconnected"));
  });
  await server.connect(transport);
  log(
    `ready — backend=${backend.name}, ` +
      `max_send=${config.maxSendSats} sats, ` +
      `daily_budget=${config.dailyBudgetSats || "off"} sats, ` +
      `approval_above=${config.confirmAboveSats ?? "off"}, ` +
      `allowed_recipients=${config.allowedRecipients.length || "all"}`,
  );
}

main().catch((err) => {
  log("fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
