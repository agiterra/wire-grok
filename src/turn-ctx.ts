/**
 * 0.2.7 (ENG-6099): context occupancy for ONE turn.
 * agy reports occupancy as session/update usage_update {used, size}. Before 0.2.7 the bridge kept the last value for
 * the whole process, so a turn with no usage_update (agy sends usage null on some short turns) logged the PREVIOUS
 * turn's number under a new timestamp. Pretzel's heartbeat turns repeated 361509 for 70 minutes and read as a boot
 * floor (Brioche 971522). take() returns this turn's reading and clears it: a turn without one logs ctx null, and the
 * readers (turn-liveness, agy-neon-watch, ctx-tokens) fall back to the last REAL reading with its real time.
 */
export type Ctx = { used: number; size: number | null };

export class TurnCtx {
  private cur: Ctx | null = null;

  /** Feed every ACP notification; only session/update usage_update with a numeric `used` counts. */
  observe(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const u = (params as { update?: { sessionUpdate?: string; used?: unknown; size?: unknown } } | null)?.update;
    if (u?.sessionUpdate === "usage_update" && typeof u.used === "number")
      this.cur = { used: u.used, size: typeof u.size === "number" ? u.size : null };
  }

  /** This turn's reading (null if agy sent none), then reset for the next turn. */
  take(): Ctx | null {
    const c = this.cur;
    this.cur = null;
    return c;
  }
}
