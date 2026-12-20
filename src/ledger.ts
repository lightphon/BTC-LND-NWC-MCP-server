/**
 * Persistent record of recent payments, the basis of the 24h budget.
 *
 * A small SQLite database in the user's data directory, so that the budget
 * survives restarts and is shared by every server process working on the
 * same wallet (e.g. one started by Claude Desktop and one by an editor).
 * SQLite provides the locking between them and the crash safety.
 *
 * Opened on first use. If it cannot be read or written every operation
 * throws: with no reliable record of past spending, nothing may be spent.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const DAY_MS = 24 * 60 * 60 * 1000;
const IN_MEMORY = ":memory:";

/** "pending": reserved, or the outcome is unknown. Counts as spent. */
export type LedgerStatus = "pending" | "spent";

export interface PendingPayment {
  id: number;
  paymentHash: string;
  /** Amount of the payment, routing fee excluded. */
  amountSats: number;
}

export class LedgerError extends Error {
  constructor(path: string, cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    super(
      `The spending ledger ${path} cannot be used (${msg}). Payments are ` +
        "blocked, because the 24h budget cannot be checked without it.",
    );
    this.name = "LedgerError";
  }
}

export class Ledger {
  private db?: DatabaseSync;

  /**
   * @param path   database file; in memory if omitted
   * @param wallet payments of different wallets are kept apart
   */
  constructor(
    private readonly path = IN_MEMORY,
    private readonly wallet = "default",
  ) {}

  private open(): DatabaseSync {
    if (this.db) return this.db;
    // Loaded here rather than imported on top, so that an old Node.js
    // gives a readable error instead of failing to start.
    let sqlite: typeof import("node:sqlite");
    try {
      sqlite = createRequire(import.meta.url)("node:sqlite");
    } catch {
      throw new Error(`Node.js 22.13 or newer is needed, not ${process.version}`);
    }
    if (this.path !== IN_MEMORY) {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    }
    const db = new sqlite.DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS payments (
          id           INTEGER PRIMARY KEY,
          wallet       TEXT NOT NULL,
          payment_hash TEXT NOT NULL,
          amount_sats  INTEGER NOT NULL, -- without routing fee
          total_sats   INTEGER NOT NULL, -- counted towards the budget
          status       TEXT NOT NULL CHECK (status IN ('pending', 'spent')),
          created_at   INTEGER NOT NULL  -- Unix time in ms
        ) STRICT;
        CREATE INDEX IF NOT EXISTS payments_by_wallet
          ON payments (wallet, created_at);
      `);
      if (this.path !== IN_MEMORY) chmodSync(this.path, 0o600);
    } catch (err) {
      db.close();
      throw err;
    }
    this.db = db;
    return db;
  }

  private use<T>(fn: (db: DatabaseSync) => T): T {
    try {
      return fn(this.open());
    } catch (err) {
      throw new LedgerError(this.path, err);
    }
  }

  /** Total counted towards the budget in the trailing 24 hours. */
  total(now = Date.now()): number {
    return this.use((db) => this.sum(db, now));
  }

  private sum(db: DatabaseSync, now: number): number {
    const row = db
      .prepare(
        "SELECT COALESCE(SUM(total_sats), 0) AS total FROM payments " +
          "WHERE wallet = ? AND created_at > ?",
      )
      .get(this.wallet, now - DAY_MS);
    return Number(row?.total);
  }

  /**
   * Add a payment if `allow` accepts the current total. Check and insert
   * are one transaction that excludes every other process, so two
   * payments can never both fit into the same remaining budget.
   * `allow` refuses by throwing; its error is passed on unchanged.
   */
  add(
    entry: {
      paymentHash: string;
      amountSats: number;
      totalSats: number;
      status: LedgerStatus;
    },
    allow: (total: number) => void = () => undefined,
  ): number {
    const now = Date.now();
    let refusal: { error: unknown } | undefined;
    const id = this.use((db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("DELETE FROM payments WHERE created_at <= ?").run(
          now - DAY_MS,
        );
        try {
          allow(this.sum(db, now));
        } catch (error) {
          refusal = { error };
          db.exec("ROLLBACK");
          return 0;
        }
        const { lastInsertRowid } = db
          .prepare(
            "INSERT INTO payments (wallet, payment_hash, amount_sats, " +
              "total_sats, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            this.wallet,
            entry.paymentHash,
            entry.amountSats,
            entry.totalSats,
            entry.status,
            now,
          );
        db.exec("COMMIT");
        return Number(lastInsertRowid);
      } catch (err) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    });
    if (refusal) throw refusal.error;
    return id;
  }

  /** The payment went through: count what it really cost. */
  markSpent(id: number, totalSats: number): void {
    this.use((db) =>
      db
        .prepare(
          "UPDATE payments SET status = 'spent', total_sats = ? WHERE id = ?",
        )
        .run(totalSats, id),
    );
  }

  /** The payment did not happen. */
  remove(id: number): void {
    this.use((db) => db.prepare("DELETE FROM payments WHERE id = ?").run(id));
  }

  /** Whether a payment with this hash is already counted as spent. */
  isSpent(paymentHash: string): boolean {
    return this.use(
      (db) =>
        db
          .prepare(
            "SELECT 1 FROM payments WHERE wallet = ? AND payment_hash = ? " +
              "AND status = 'spent'",
          )
          .get(this.wallet, paymentHash) !== undefined,
    );
  }

  /** Pending payments created at least `minAgeMs` ago. */
  pending(minAgeMs = 0): PendingPayment[] {
    const now = Date.now();
    return this.use((db) =>
      db
        .prepare(
          "SELECT id, payment_hash, amount_sats FROM payments WHERE " +
            "wallet = ? AND status = 'pending' AND created_at > ? " +
            "AND created_at <= ? ORDER BY created_at",
        )
        .all(this.wallet, now - DAY_MS, now - minAgeMs)
        .map((r) => ({
          id: Number(r.id),
          paymentHash: String(r.payment_hash),
          amountSats: Number(r.amount_sats),
        })),
    );
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}
