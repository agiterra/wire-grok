import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Requeuer, agyTranscriptErrors, classifyCause, requeueConfigFromEnv } from "./turn-requeue.ts";
import { timeoutNotice } from "./turn-timeout.ts";
import type { QueuedEvent } from "./gate.ts";

const ev = (seq: number, source = "fondant", topic = "heartbeat"): QueuedEvent => ({ text: `e${seq}`, topic, source, seq });
const FIRST = { idleMs: 120_000, cancelHonored: true, phase: "first-output" as const };

describe("Requeuer", () => {
  test("first-output + cancel honoured: requeued, attempts count up to max, then dropped", () => {
    const r = new Requeuer(3);
    for (const a of [1, 2, 3]) {
      const d = r.decide(FIRST, [ev(1)]);
      expect(d.requeue.length).toBe(1);
      expect(d.attempt).toBe(a);
    }
    const d = r.decide(FIRST, [ev(1)]);
    expect(d.requeue.length).toBe(0);
    expect(d.dropped.length).toBe(1);
  });

  test("idle-phase timeout is never requeued (tools may have run)", () => {
    const d = new Requeuer(3).decide({ idleMs: 600_000, cancelHonored: true, phase: "idle" }, [ev(1)]);
    expect(d.requeue.length).toBe(0);
    expect(d.dropped.length).toBe(1);
  });

  test("cancel NOT honoured is never requeued (the child may still run the prompt)", () => {
    const d = new Requeuer(3).decide({ ...FIRST, cancelHonored: false }, [ev(1)]);
    expect(d.requeue.length).toBe(0);
  });

  test("max 0 disables", () => {
    expect(new Requeuer(0).decide(FIRST, [ev(1)]).requeue.length).toBe(0);
  });

  test("answered() resets the count", () => {
    const r = new Requeuer(1);
    expect(r.decide(FIRST, [ev(1)]).requeue.length).toBe(1);
    r.answered([ev(1)]);
    expect(r.decide(FIRST, [ev(1)]).requeue.length).toBe(1);
  });

  test("mixed batch: an event at its limit drops, a fresh one requeues", () => {
    const r = new Requeuer(1);
    r.decide(FIRST, [ev(1)]);
    const d = r.decide(FIRST, [ev(1), ev(2)]);
    expect(d.requeue.map((e) => e.seq)).toEqual([2]);
    expect(d.dropped.map((e) => e.seq)).toEqual([1]);
  });
});

describe("agy transcript cause", () => {
  function fixture(lines: object[]): { dir: string; thread: string } {
    const dir = mkdtempSync(join(tmpdir(), "agy-"));
    const thread = "t1";
    const logs = join(dir, "antigravity-cli", "brain", thread, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), "{cut line\n" + lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return { dir, thread };
  }
  const E503 = "API error (attempt 1): UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-medium on the server";

  test("errors since the turn start only; 503 -> vendor_capacity", () => {
    const { dir, thread } = fixture([
      { type: "ERROR_MESSAGE", error: "old", created_at: "2026-12-03T16:00:03Z" },
      { type: "USER_INPUT", created_at: "2026-12-03T16:10:00Z" },
      { type: "ERROR_MESSAGE", error: E503, created_at: "2026-12-03T16:10:05Z" },
      { type: "ERROR_MESSAGE", error: E503.replace("attempt 1", "attempt 2"), created_at: "2026-12-03T16:10:11Z" },
    ]);
    const errs = agyTranscriptErrors(dir, thread, Date.parse("2026-12-03T16:10:00.090Z"));
    expect(errs.length).toBe(2);
    const c = classifyCause(errs);
    expect(c?.kind).toBe("vendor_capacity");
    expect(c?.count).toBe(2);
    expect(c?.last).toContain("attempt 2");
  });

  test("same-second error counts (created_at has 1 s resolution)", () => {
    const { dir, thread } = fixture([{ type: "ERROR_MESSAGE", error: E503, created_at: "2026-12-03T16:10:00Z" }]);
    expect(agyTranscriptErrors(dir, thread, Date.parse("2026-12-03T16:10:00.900Z")).length).toBe(1);
  });

  test("other errors -> vendor_error; none -> null", () => {
    expect(classifyCause([{ at: "x", error: "INVALID_ARGUMENT bad schema" }])?.kind).toBe("vendor_error");
    expect(classifyCause([])).toBeNull();
  });

  test("missing transcript throws (caller logs it, never silent)", () => {
    expect(() => agyTranscriptErrors("/nonexistent", "t", 0)).toThrow();
  });
});

describe("notice", () => {
  const base = { lane: "pretzel", turnId: "32", info: FIRST, batch: [ev(979087)], notifyCsv: "brioche", operatorCsv: "" };

  test("names the cause, the requeue, and the runtime", () => {
    const n = timeoutNotice({ ...base, runtime: "agy",
      cause: { kind: "vendor_capacity", count: 6, last: "UNAVAILABLE (code 503)" },
      requeue: { count: 1, attempt: 1, max: 3, delaySecs: 60 } });
    const t = n.payload.text as string;
    expect(t).toContain("from agy");
    expect(t).not.toContain("grok");
    expect(t).toContain("vendor 503, no model capacity (6 failed");
    expect(t).toContain("go back on the queue in 60 s (attempt 1/3)");
    expect(t).not.toContain("got no answer");
    expect(n.payload.requeued).toBe(1);
  });

  test("no requeue keeps the old 'got no answer' line", () => {
    const t = timeoutNotice(base).payload.text as string;
    expect(t).toContain("got no answer");
    expect(t).toContain("from grok");
  });

  test("env config", () => {
    expect(requeueConfigFromEnv({}, () => {})).toEqual({ max: 3, delayMs: 60_000 });
    expect(requeueConfigFromEnv({ GROK_TURN_REQUEUE_MAX: "0", GROK_TURN_REQUEUE_DELAY_SECS: "5" }, () => {})).toEqual({ max: 0, delayMs: 5000 });
    const w: string[] = [];
    expect(requeueConfigFromEnv({ GROK_TURN_REQUEUE_MAX: "x" }, (m) => w.push(m)).max).toBe(3);
    expect(w.length).toBe(1);
  });
});
