# Changelog

## 0.5.1 (2026-12-27)

**Security release: please update, above all if you use `CONFIRM_ABOVE_SATS`.**

### Security

- **An approval could be used for a larger payment.** After you approved an
  amount for an invoice that doesn't specify one, the agent could pay the same
  invoice with a higher amount without asking you again.
  - Affected: copies of 0.5.0 downloaded since 20 December 2026, with
    `CONFIRM_ABOVE_SATS` set and an MCP client that can't ask by itself, so
    that the approval page opens in the browser.
  - `MAX_SEND_SATS` and `DAILY_BUDGET_SATS` still applied.
  - Now an approval covers one invoice and one amount.
- A web server that never stopped sending data could make the MCP server run
  out of memory.
- `Bob@example.com` passed an `ALLOWED_RECIPIENTS` entry for
  `bob@example.com`, but could reach a different account.
- The setup wizard now also restricts the permissions of a `.env` file that
  already existed.

### Payments

- A call now ends before MCP clients usually give up on it (60 seconds),
  waiting for your approval included. Before, the agent might not learn that
  the outcome of a payment was unknown, and pay again.
- L402: a URL is not paid again if the server took the money but never
  accepted the token, nor by two calls at the same time.
- NWC: pending and failed payments are listed, unknown error codes no longer
  count as "not paid", and a reply that can't be read no longer ends the
  server.
- An invoice that the wallet reports as already paid is counted once in the
  24h budget.

### Added

- [Rizful](https://rizful.com) among the NWC wallets, in the README and in the
  setup wizard. Outgoing payments are now also found with wallets that, like
  Rizful, look up incoming invoices only. Tested against a simulated wallet:
  reports from real accounts are welcome.

### Setup

- The wizard refuses mistyped numbers. An empty 24h budget no longer means "no
  budget", and an empty prune size no longer means a full archival node.
- Bitcoin Core starts when its data folder has been moved. If you use this,
  generate the stack again.
- `~` works in `BTC_MCP_DATA_DIR`, `LND_MACAROON_PATH` and `LND_TLS_CERT_PATH`.
- The address of the approval page is logged when no browser can be opened.

### Updating

```bash
git pull
npm install
npm run build
```

Then restart your MCP client. No setting has to be changed. If
`BTC_MCP_DATA_DIR` starts with `~`, the spending of the last 24 hours starts
again from zero, because the folder is now a different one.
