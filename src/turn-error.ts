/**
 * 0.2.4 (ENG-6100): a turn that ended in a vendor error produced no answer. The persona never saw it: agy logs the
 * error in its own step record, not in the conversation the model reads. So the bridge carries it forward:
 *   - turnErrorNote(): a short note prepended to the NEXT injected turn, so the persona can report it.
 *   - The first error of a run of consecutive errors is also sent on the Wire (index.ts), because when EVERY turn
 *     fails (a bad tool schema, ENG-6100's case) the persona never gets a turn that works to report from.
 * The failed batch is NOT requeued: a persistent error would then loop on the same events forever.
 */
export type TurnErrorFields = {
  status?: string;
  err?: string;
  vendor?: { status?: string | null; code?: number | null; message?: string; resetsInS?: number | null };
};
export type UnansweredEvent = { topic: string; source?: string | null; seq?: number | null };

export const ERROR_STATUSES = ["error", "quota_exhausted"];

/** One line per field. Bounded: the message is capped at 600 chars and at most 10 unanswered events are listed. */
export function turnErrorNote(fields: TurnErrorFields, batch: UnansweredEvent[]): string {
  const v = fields.vendor;
  const what = v?.status ? `${v.status} (code ${v.code ?? "?"}): ${v.message ?? ""}` : (fields.err ?? "unknown error");
  const lines = [
    `[bridge] Your previous turn failed with a model API error and produced no answer (status ${fields.status ?? "error"}).`,
    `[bridge] Error: ${what.trim().slice(0, 600)}`,
  ];
  if (batch.length) {
    const shown = batch.slice(0, 10).map((e) => `${e.topic}${e.source ? ` from ${e.source}` : ""}${e.seq != null ? ` seq ${e.seq}` : ""}`);
    const more = batch.length > 10 ? ` (+${batch.length - 10} more)` : "";
    lines.push(`[bridge] Those events were not answered and are not re-sent: ${shown.join("; ")}${more}.`);
  }
  lines.push("[bridge] Report this error to whoever needs it. The events below are new.");
  return lines.join("\n") + "\n\n";
}
