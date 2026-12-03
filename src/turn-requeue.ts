/**
 * 0.2.9 (Brioche 979094/979096, ENG-6099): a first-output timeout names its cause, and its events go back on the queue.
 *
 * WHY: 12-03 15Z Google answered gemini-4-neon-medium with 503 "No capacity available for model … on the server"
 * (29 in hour 15Z, 8 in 16Z). agy retries that in silence, with backoff (attempt 6 at +98 s, attempt 8 seen), and
 * sends nothing over ACP while it does. The 120 s first-output limit then cancels the turn, and its events were
 * dropped ("got no answer"). Two of Pretzel's turns were lost that way in 28 min.
 *
 * CAUSE: agy writes each failed model call into its own transcript as an ERROR_MESSAGE step
 * (<gemini-dir>/antigravity-cli/brain/<threadId>/.system_generated/logs/transcript.jsonl). The bridge reads the tail
 * of that file for errors since the turn started and puts them on the notice. Nothing found = cause unknown, said so.
 *
 * REQUEUE: ONLY a first-output timeout whose cancel was honoured. In that phase the model produced nothing, so no tool
 * ran and a re-injection cannot repeat a side effect. An idle-phase timeout may have run tools: never requeued.
 * Each event is requeued at most GROK_TURN_REQUEUE_MAX times (default 3; 0 disables), after
 * GROK_TURN_REQUEUE_DELAY_SECS (default 60), so a long outage cannot loop forever.
 */

import { closeSync, openSync, readSync, fstatSync } from "node:fs";
import { join } from "node:path";
import type { QueuedEvent } from "./gate.js";
import type { TimeoutInfo } from "./turn-timeout.js";

export const DEFAULT_REQUEUE_MAX = 3;
export const DEFAULT_REQUEUE_DELAY_SECS = 60;
const TAIL_BYTES = 256 * 1024;

export type VendorError = { at: string; error: string };
export type TimeoutCause = { kind: "vendor_capacity" | "vendor_error"; count: number; last: string } | null;

/** ERROR_MESSAGE steps in agy's transcript at or after sinceMs (created_at has 1 s resolution, so floor). */
export function agyTranscriptErrors(geminiDir: string, threadId: string, sinceMs: number): VendorError[] {
  const f = join(geminiDir, "antigravity-cli", "brain", threadId, ".system_generated", "logs", "transcript.jsonl");
  let text: string;
  let fd = -1;
  try {
    fd = openSync(f, "r");
    const size = fstatSync(fd).size;
    const n = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    text = buf.toString("utf8");
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  const floor = Math.floor(sinceMs / 1000) * 1000;
  const out: VendorError[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("ERROR_MESSAGE")) continue;
    let d: { type?: string; error?: string; created_at?: string };
    try { d = JSON.parse(line); } catch { continue; } // the first line of a tail read is usually cut
    if (d.type !== "ERROR_MESSAGE" || !d.error || !d.created_at) continue;
    const t = Date.parse(d.created_at);
    if (Number.isFinite(t) && t >= floor) out.push({ at: d.created_at, error: d.error });
  }
  return out;
}

export function classifyCause(errors: VendorError[]): TimeoutCause {
  if (errors.length === 0) return null;
  const last = errors[errors.length - 1].error.slice(0, 300);
  const capacity = errors.some((e) => /No capacity available|UNAVAILABLE \(code 503\)/.test(e.error));
  return { kind: capacity ? "vendor_capacity" : "vendor_error", count: errors.length, last };
}

export function requeueConfigFromEnv(env: Record<string, string | undefined>, warn: (m: string) => void): { max: number; delayMs: number } {
  const num = (raw: string | undefined, d: number, name: string) => {
    if (raw === undefined || raw.trim() === "") return d;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) { warn(`${name}=${JSON.stringify(raw)} is not a non-negative number; using ${d}`); return d; }
    return n;
  };
  return {
    max: Math.floor(num(env.GROK_TURN_REQUEUE_MAX, DEFAULT_REQUEUE_MAX, "GROK_TURN_REQUEUE_MAX")),
    delayMs: num(env.GROK_TURN_REQUEUE_DELAY_SECS, DEFAULT_REQUEUE_DELAY_SECS, "GROK_TURN_REQUEUE_DELAY_SECS") * 1000,
  };
}

function key(e: QueuedEvent): string {
  return e.seq != null ? `${e.source}#${e.seq}` : `${e.source}|${e.topic}|${e.text.length}|${e.text.slice(0, 200)}`;
}

/** Per-event requeue counter. decide() says which events of a timed-out batch go back, and which are given up. */
export class Requeuer {
  private counts = new Map<string, number>();
  constructor(private max: number) {}

  decide(info: TimeoutInfo, batch: QueuedEvent[]): { requeue: QueuedEvent[]; dropped: QueuedEvent[]; attempt: number } {
    const eligible = this.max > 0 && info.phase === "first-output" && info.cancelHonored;
    if (!eligible) return { requeue: [], dropped: batch, attempt: 0 };
    const requeue: QueuedEvent[] = [];
    const dropped: QueuedEvent[] = [];
    let attempt = 0;
    for (const e of batch) {
      const n = (this.counts.get(key(e)) ?? 0) + 1;
      if (n > this.max) { dropped.push(e); this.counts.delete(key(e)); continue; }
      this.counts.set(key(e), n);
      attempt = Math.max(attempt, n);
      requeue.push(e);
    }
    return { requeue, dropped, attempt };
  }

  /** A turn that completed (any non-timeout status) answered its events: forget their counts. */
  answered(batch: QueuedEvent[]): void {
    for (const e of batch) this.counts.delete(key(e));
  }
}
