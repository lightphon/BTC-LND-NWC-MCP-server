/**
 * Spending guards for agent-driven payments.
 *
 * Two independent limits:
 *  - per-payment cap  (MAX_SEND_SATS): the amount of a single payment,
 *    routing fee excluded, may not exceed it; 0 disables outgoing
 *    payments entirely.
 *  - rolling 24h budget (DAILY_BUDGET_SATS): total spend over the last
 *    24 hours, routing fees included, may not exceed it; 0 disables the
 *    budget check.
 *
 * The budget is backed by a ledger on disk (see ledger.ts). It is a
 * guard-rail against runaway agents, not a security boundary against one
 * that can delete files on this computer — set conservative wallet-side
 * permissions (NWC budgets, restricted macaroons) as the real line of
 * defense.
 */
import { Ledger } from "./ledger.js";
import type { PaymentOutcome } from "./types.js";

export class SpendingLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpendingLimitError";
  }
}

/** The 24h budget is used up, possibly by payments of unknown outcome. */
export class BudgetExceededError extends SpendingLimitError {}

/**
 * Leave payments alone that may still be running, here or in another
 * process: no backend waits this long for an outcome.
 */
const RECONCILE_MIN_AGE_MS = 3 * 60 * 1000;
/** Don't ask the wallet again and again for the same answer. */
const RECONCILE_INTERVAL_MS = 15 * 1000;

export class SpendingGuard {
  private lastReconcile = 0;

  constructor(
    private readonly maxSendSats: number,
    private readonly dailyBudgetSats: number,
    private readonly ledger = new Ledger(),
  ) {}

  /** Total sats spent in the trailing 24 hours, pending ones included. */
  spentLast24h(now = Date.now()): number {
    return this.ledger.total(now);
  }

  /** Sats counted as spent although their payment is not settled (yet). */
  pendingSats(): number {
    return this.ledger.pending().reduce((sum, p) => sum + p.amountSats, 0);
  }

  /**
   * Throws SpendingLimitError if a payment of `amountSats` is not allowed.
   * `maxFeeSats` is the most that routing may add: it counts towards the
   * 24h budget, so fees can never push spending past it.
   */
  check(amountSats: number, maxFeeSats = 0): void {
    this.checkPayment(amountSats);
    if (this.dailyBudgetSats > 0) {
      this.checkBudget(amountSats + maxFeeSats, this.spentLast24h());
    }
  }

  private checkPayment(amountSats: number): void {
    if (this.maxSendSats === 0) {
      throw new SpendingLimitError(
        "Outgoing payments are disabled (MAX_SEND_SATS=0).",
      );
    }
    if (amountSats > this.maxSendSats) {
      throw new SpendingLimitError(
        `Payment of ${amountSats} sats exceeds the ` +
          `per-payment limit of ${this.maxSendSats} sats (MAX_SEND_SATS).`,
      );
    }
  }

  private checkBudget(total: number, spent: number): void {
    if (this.dailyBudgetSats > 0 && spent + total > this.dailyBudgetSats) {
      throw new BudgetExceededError(
        `Payment of ${total} sats (incl. max fee) would exceed the ` +
          `rolling 24h budget of ${this.dailyBudgetSats} sats ` +
          `(already spent: ${spent} sats).`,
      );
    }
  }

  /**
   * Atomically check and reserve budget BEFORE attempting a payment, so
   * two payments racing each other can never both slip under the budget
   * (check-then-record without a reservation would allow that, since the
   * payment itself is awaited between the two).
   *
   * On success call `commit(actualSats)` with the real amount+fee; if the
   * payment definitively failed call `release()` to return the reserved
   * budget. When the outcome is unknown call neither: the reservation
   * then keeps counting as spent until reconcile() clears it up.
   */
  reserve(
    amountSats: number,
    maxFeeSats = 0,
    paymentHash = "",
  ): {
    commit: (actualSats: number) => void;
    release: () => void;
  } {
    this.checkPayment(amountSats);
    const totalSats = amountSats + maxFeeSats;
    const id = this.ledger.add(
      { paymentHash, amountSats, totalSats, status: "pending" },
      (spent) => this.checkBudget(totalSats, spent),
    );
    // By now the payment has been decided: a ledger problem must not make
    // a successful one look failed. The reservation simply stays.
    const quietly = (fn: () => void): void => {
      try {
        fn();
      } catch (err) {
        console.error("[btc-mcp-srv]", err instanceof Error ? err.message : err);
      }
    };
    return {
      commit: (actualSats) =>
        quietly(() => {
          // Paid already: some wallets answer that with the first payment's
          // proof. An invoice can only be paid once, so count it once.
          if (paymentHash && this.ledger.isSpent(paymentHash)) {
            this.ledger.remove(id);
          } else {
            this.ledger.markSpent(id, actualSats);
          }
        }),
      release: () => quietly(() => this.ledger.remove(id)),
    };
  }

  /** Record a successful payment against the budget. */
  record(amountSats: number): void {
    this.ledger.add({
      paymentHash: "",
      amountSats,
      totalSats: amountSats,
      status: "spent",
    });
  }

  /**
   * Clear up payments whose outcome was unknown, or that were interrupted
   * by a crash: return the budget of those that failed and count the real
   * cost of those that went through. What the wallet cannot tell for sure
   * stays reserved. Never throws.
   */
  async reconcile(
    lookup: (paymentHashes: string[]) => Promise<Map<string, PaymentOutcome>>,
    minAgeMs = RECONCILE_MIN_AGE_MS,
  ): Promise<void> {
    const now = Date.now();
    if (now - this.lastReconcile < RECONCILE_INTERVAL_MS) return;
    try {
      const pending = this.ledger.pending(minAgeMs).filter((p) => p.paymentHash);
      if (pending.length === 0) return;
      this.lastReconcile = now;
      const outcomes = await lookup([
        ...new Set(pending.map((p) => p.paymentHash)),
      ]);
      for (const { id, paymentHash, amountSats } of pending) {
        const outcome = outcomes.get(paymentHash);
        if (outcome?.state === "failed") {
          this.ledger.remove(id);
        } else if (outcome?.state === "settled") {
          // An invoice can only be paid once, however many attempts.
          if (this.ledger.isSpent(paymentHash)) this.ledger.remove(id);
          else this.ledger.markSpent(id, amountSats + outcome.feeSats);
        }
      }
    } catch (err) {
      console.error(
        "[btc-mcp-srv] could not check pending payments:",
        err instanceof Error ? err.message : err,
      );
    }
  }
}
