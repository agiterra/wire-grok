import { describe, expect, test } from "bun:test";
import { turnErrorNote } from "./turn-error.ts";

describe("ENG-6100 turnErrorNote", () => {
  test("names the vendor status, code and message, and lists the unanswered events", () => {
    const note = turnErrorNote(
      { status: "error", vendor: { status: "INVALID_ARGUMENT", code: 400, message: "* tools[14]...items: missing field." } },
      [{ topic: "webhook.ipc", source: "brioche", seq: 42 }, { topic: "bridge.boot" }]);
    expect(note).toContain("INVALID_ARGUMENT (code 400): * tools[14]...items: missing field.");
    expect(note).toContain("webhook.ipc from brioche seq 42; bridge.boot");
    expect(note.endsWith("\n\n")).toBe(true);
  });

  test("a JSON-RPC error without vendor fields falls back to err; long input is bounded", () => {
    const note = turnErrorNote({ status: "quota_exhausted", err: "x".repeat(5000) },
      Array.from({ length: 13 }, (_, i) => ({ topic: "t", seq: i })));
    expect(note).toContain("status quota_exhausted");
    expect(note).toContain("(+3 more)");
    expect(note.length).toBeLessThan(1200);
  });
});
