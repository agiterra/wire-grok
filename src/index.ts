#!/usr/bin/env bun
/**
 * grok-wire-bridge — Wire sidecar for a single Grok agent.
 *
 * The grok analog of codex-wire-bridge: closes Grok's channel-injection gap.
 * CC agents get Wire events pushed into their conversation by the wire plugin;
 * Grok (phase-1 runtime) was OUTBOUND-only via its wire-ipc MCP. This bridge
 * holds the agent's Wire SSE connection (wire-tools WireConnection — heartbeats,
 * reconnect, frozen-worker watchdog) and a `grok agent stdio` ACP session;
 * channel events become session/prompt turns, queued while a turn is in flight
 * and flushed as one batched turn on completion.
 *
 * Env (identity flows exactly like a crew spawn):
 *   AGENT_ID            required — Wire agent id (and session owner)
 *   AGENT_PRIVATE_KEY   required — base64 PKCS8 Ed25519 (register_agent fresh-mode output)
 *   WIRE_URL            required — gateway base URL
 *   PROJECT_DIR         required — cwd for the grok ACP session
 *   AGENT_NAME          optional — display name (defaults to AGENT_ID)
 *   INITIAL_PROMPT      optional — first turn (role/task brief), sent through the gate
 *   GROK_MODEL          optional — model id (default grok-4.5)
 *   GROK_BIN            optional — grok binary path (default: "grok" on PATH)
 *   STATE_DIR           optional — sessionId persistence (default ~/.wire/grok-bridge)
 *   GROK_TURN_TIMEOUT_SECS       optional — per-turn IDLE timeout (default 600; 0 disables; turn-timeout.ts)
 *   GROK_TURN_CANCEL_GRACE_SECS  optional — wait after session/cancel before abandoning (default 30)
 *   GROK_TURN_TIMEOUT_NOTIFY     optional — csv of agents told about a timed-out turn (default brioche)
 *
 * 0.2.0 — ACP_AGENT=antigravity drives Google's `agy acp` (Gemini 4 Neon) instead of grok:
 *   ACP_AGENT              optional — grok (default) | antigravity
 *   AGY_MODEL              antigravity model id, pinned via session/set_model (default gemini-4-neon-high)
 *   AGY_BIN                agy binary (default "agy" on PATH)
 *   AGY_GEMINI_DIR         per-lane --gemini-dir (token copy, conversations, logs); also the activity probe root
 *   AGY_ADD_DIRS           colon list of extra --add-dir workspace roots
 *   ACP_MCP_SERVERS_FILE   JSON array of ACP McpServer entries for session/new|load (either agent)
 *
 * Outbound is NOT this bridge's job: grok agents send via their wire-ipc MCP
 * entry in ~/.grok/config.toml, unchanged.
 */

import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { TurnCtx } from "./turn-ctx";
import { join } from "path";
import { WireConnection } from "@agiterra/wire-tools/connection";
import { importKeyPair } from "@agiterra/wire-tools/crypto";
import { GrokAcpClient, acpAgentFromEnv } from "./grok-acp.js";
import { TurnGate, formatBatch, shouldSteerInFlight, type QueuedEvent } from "./gate.js";
import { enrichInjectedPrompt } from "./enrich.js";
import { startRpcHatch } from "./rpc-hatch.js";
import { isCancelTopic, decideCancel, DEFAULT_CONTROL_ALLOW } from "./control.js";
import { sendSignedMessage } from "@agiterra/wire-tools/http";
import { LogSink } from "./log-sink.ts";
import { turnErrorNote, ERROR_STATUSES, type TurnErrorFields } from "./turn-error.ts";
import { newestSessionWriteMs, newestFileWriteMs } from "./session-activity.ts";
import pkg from "../package.json" with { type: "json" };
import { turnTimeoutFromEnv, timeoutNotice, DEFAULT_TIMEOUT_NOTIFY, type TimeoutInfo } from "./turn-timeout.js";
import { Requeuer, agyTranscriptErrors, classifyCause, requeueConfigFromEnv, type TimeoutCause } from "./turn-requeue.ts";
import { bootKickoffAlreadyDelivered, deriveKickoffId, isDuplicateKickoff, kickoffTaskText, markSuppressed, readKickoff, recordKickoff } from "./kickoff-once.ts";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`[grok-wire-bridge] fatal: ${name} env var required`);
    process.exit(1);
  }
  return v;
}

const agentId = requireEnv("AGENT_ID");
const agentName = process.env.AGENT_NAME ?? agentId;
const wireUrl = requireEnv("WIRE_URL");
const projectDir = requireEnv("PROJECT_DIR");
const acpAgent = acpAgentFromEnv(process.env);
const model = acpAgent === "antigravity"
  ? (process.env.AGY_MODEL ?? "gemini-4-neon-high")
  : (process.env.GROK_MODEL ?? "grok-4.5");
const stateDir = process.env.STATE_DIR ?? join(process.env.HOME ?? "/tmp", ".wire", "grok-bridge");
const statePath = join(stateDir, `${agentId}.json`);

// Never console.error: a synchronous terminal write that stalls stops every timer, the turn idle timeout included
// (log-sink.ts). The file is the evidence; the screen shows it through `tail -F`, which can block without blocking us.
// GROK_HOME is a lane's own dir, which lane-reap already removes; GROK_BRIDGE_LOG overrides.
const logFile = process.env.GROK_BRIDGE_LOG
  || (process.env.GROK_HOME ? join(process.env.GROK_HOME, "bridge.log") : join(stateDir, `${agentId}.bridge.log`));
const sink = new LogSink({ file: logFile, tty: true, onTerminalLost: () => {
  // The screen is gone (log-sink.ts TERMINAL LOSS). Exit as the old console.error EIO did, so no bridge outlives its lane.
  log("error", "terminal lost (screen closed) — exiting", { logFile });
  process.exit(129);
} });

function log(level: string, msg: string, fields?: Record<string, unknown>) {
  sink.line(JSON.stringify({ t: new Date().toISOString(), level, name: "grok-wire-bridge", agent: agentId, msg, ...fields }));
}

function readState(): { threadId: string } | null {
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

function writeState(threadId: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify({ threadId, agentId, projectDir, updatedAt: new Date().toISOString() }) + "\n");
}

const gate = new TurnGate();
let threadId = "";
let activeTurnId = "";
let activeBatch: QueuedEvent[] = [];
let signingKey: CryptoKey | null = null;
const turnTimeout = turnTimeoutFromEnv(process.env, (msg) => log("warn", msg));
// 0.2.9: first-output timeouts requeue their events (turn-requeue.ts). turnStartedMs bounds the agy error read.
const requeueCfg = requeueConfigFromEnv(process.env, (msg) => log("warn", msg));
const requeuer = new Requeuer(requeueCfg.max);
let turnStartedMs = 0;

// System topics that must never become model turns — a model invocation per
// keepalive is pure token burn carrying zero information.
const SKIP_TOPICS = new Set([
  "wire.keepalive",
  "wire.connection_state",
  // RPC request/reply must not become model turns. Replies belong to an
  // RpcClient on THIS connection, not a second SSE.
  "rpc.request",
  "rpc.reply",
  "webhook.rpc.request",
  "webhook.rpc.reply",
]);

/** ACP_MCP_SERVERS_FILE: a lane's MCP servers (wire-ipc etc.), written 0600 by the launcher. Unreadable = fatal. */
function mcpServersFromEnv(): Record<string, unknown>[] {
  const f = process.env.ACP_MCP_SERVERS_FILE;
  if (!f) return [];
  const v = JSON.parse(readFileSync(f, "utf8"));
  if (!Array.isArray(v)) throw new Error(`ACP_MCP_SERVERS_FILE ${f} is not a JSON array`);
  return v;
}

/** Newest write by the ACP agent outside our stdio stream (sub-agents), for the idle timer (0.1.13). */
function activityProbe(): (() => number | null) | undefined {
  if (acpAgent === "antigravity") {
    const dir = process.env.AGY_GEMINI_DIR;
    return dir ? () => newestFileWriteMs(join(dir, "antigravity-cli", "conversations")) : undefined;
  }
  return process.env.GROK_HOME ? () => newestSessionWriteMs(process.env.GROK_HOME!) : undefined;
}

const turnCtx = new TurnCtx();
/** ENG-6100: the note for the next injected turn after a failed one, and whether we are inside a run of failures. */
let pendingErrorNote = "";
let inErrorRun = false;

const grok = new GrokAcpClient({
  cwd: projectDir,
  agent: acpAgent,
  mcpServers: mcpServersFromEnv(),
  model,
  log: (level, msg, fields) => log(level, msg, fields),
  onStderr: (chunk) => sink.raw(chunk),
  turnTimeout,
  // 0.1.13: a sub-agent's session writes count as turn activity (session-activity.ts).
  lastActivityMs: activityProbe(),
  onNotification: (method, params) => {
    // 0.2.2: agy reports context occupancy as session/update usage_update {used, size}. The latest one rides on the
    // next "turn completed" line, with the model, so the lane token ledger reads both from bridge.log (j:2682).
    // 0.2.7: per turn only; a turn with no usage_update logs ctx null (turn-ctx.ts, ENG-6099).
    turnCtx.observe(method, params);
    if (method === "turn/completed") {
      const turn = (params as { turn?: { id?: string; status?: string; usage?: unknown; timeout?: TimeoutInfo; err?: string; vendor?: TurnErrorFields["vendor"] } }).turn;
      // 0.2.3: status quota_exhausted|error carries err (the raw JSON-RPC error); agy-quota-watch reads these lines.
      log(["timeout", "auth_required", "quota_exhausted", "error"].includes(turn?.status ?? "") ? "error" : "info", "turn completed",
        { status: turn?.status, model, usage: turn?.usage, ctx: turnCtx.take(), timeout: turn?.timeout, err: turn?.err, vendor: turn?.vendor });
      // 0.2.4 (ENG-6100): a failed model call is carried into the next turn, and the first of a run goes on the Wire.
      if (ERROR_STATUSES.includes(turn?.status ?? "")) {
        pendingErrorNote = turnErrorNote(turn ?? {}, activeBatch);
        if (!inErrorRun) reportTurnError(turn?.id ?? activeTurnId, turn ?? {}, activeBatch);
        inErrorRun = true;
      } else if (turn?.status !== "timeout" && turn?.status !== "auth_required") inErrorRun = false;
      if (turn?.status === "timeout" && turn.timeout) handleTimeout(turn.id ?? activeTurnId, turn.timeout, activeBatch);
      else requeuer.answered(activeBatch);
      if (turn?.status === "auth_required") reportAuthRequired(turn.id ?? activeTurnId, activeBatch);
      activeTurnId = "";
      activeBatch = [];
      if (gate.complete()) void pump();
    }
  },
});

/** agy only: what agy logged as the failed model calls of this turn. A read failure is logged, never thrown. */
function timeoutCause(): TimeoutCause {
  const dir = process.env.AGY_GEMINI_DIR;
  if (acpAgent !== "antigravity" || !dir || !threadId) return null;
  try {
    return classifyCause(agyTranscriptErrors(dir, threadId, turnStartedMs));
  } catch (e) {
    log("error", "agy transcript error read failed — timeout cause unknown", { dir, threadId, err: String(e), stack: (e as Error)?.stack });
    return null;
  }
}

/** 0.2.9: name the cause, requeue what is safe to requeue (first-output + cancel honoured), then report. */
function handleTimeout(turnId: string, info: TimeoutInfo, batch: QueuedEvent[]): void {
  const cause = timeoutCause();
  const { requeue, dropped, attempt } = requeuer.decide(info, batch);
  log(requeue.length ? "warn" : "error", "turn timeout outcome", { turnId, phase: info.phase, cause, requeued: requeue.length,
    dropped: dropped.map((e) => ({ source: e.source, topic: e.topic, seq: e.seq ?? null })), attempt, delayMs: requeueCfg.delayMs });
  if (requeue.length) {
    setTimeout(() => {
      log("info", "requeueing events of a timed-out turn", { turnId, events: requeue.length, attempt });
      for (const ev of requeue) if (gate.push(ev)) void pump();
    }, requeueCfg.delayMs);
  }
  reportTimeout(turnId, info, batch, cause,
    requeue.length ? { count: requeue.length, attempt, max: requeueCfg.max, delaySecs: requeueCfg.delayMs / 1000 } : undefined);
}

/** A timed-out turn is announced on the Wire (ASK-54): its senders got no answer, and the lane may be wedged. */
function reportTimeout(turnId: string, info: TimeoutInfo, batch: QueuedEvent[], cause: TimeoutCause = null,
  requeue?: { count: number; attempt: number; max: number; delaySecs: number }): void {
  const { dests, payload } = timeoutNotice({
    lane: agentId, turnId, info, batch, cause, requeue, runtime: acpAgent === "antigravity" ? "agy" : "grok",
    notifyCsv: process.env.GROK_TURN_TIMEOUT_NOTIFY ?? DEFAULT_TIMEOUT_NOTIFY,
    operatorCsv: process.env.BRIDGE_CONTROL_ALLOW ?? DEFAULT_CONTROL_ALLOW,
  });
  if (!signingKey) { log("error", "turn timeout NOT reported — no signing key yet", { turnId, dests }); return; }
  for (const dest of dests) {
    sendSignedMessage(wireUrl, agentId, signingKey, "bridge.turn.timeout", payload, dest)
      .then(() => log("info", "bridge.turn.timeout sent", { to: dest, turnId }))
      .catch((e: unknown) => log("error", "bridge.turn.timeout send failed", { to: dest, turnId, err: String(e) }));
  }
}

/**
 * agy answered a turn with only "Verification Required" (account-level 403). Nothing the lane can fix: every
 * later turn fails the same way. Say so on the Wire to the timeout list, once per turn, so it is never silent.
 */
function reportAuthRequired(turnId: string, batch: QueuedEvent[]): void {
  const dests = (process.env.GROK_TURN_TIMEOUT_NOTIFY ?? DEFAULT_TIMEOUT_NOTIFY).split(",").map((s) => s.trim()).filter(Boolean);
  const payload = { lane: agentId, turnId, agent: acpAgent, model, status: "auth_required",
    detail: "agy returned 'Verification Required': the Google account needs verification (403 PERMISSION_DENIED). Every turn will fail until a human verifies it.",
    unanswered: batch.map((e) => ({ topic: e.topic, source: e.source ?? null, seq: e.seq ?? null })) };
  if (!signingKey) { log("error", "auth_required NOT reported — no signing key yet", { turnId, dests }); return; }
  for (const dest of dests) {
    sendSignedMessage(wireUrl, agentId, signingKey, "bridge.turn.auth_required", payload, dest)
      .then(() => log("info", "bridge.turn.auth_required sent", { to: dest, turnId }))
      .catch((e: unknown) => log("error", "bridge.turn.auth_required send failed", { to: dest, turnId, err: String(e) }));
  }
}

/**
 * ENG-6100: the first failed turn of a run is sent to the timeout notify list. One per run, not one per turn: a
 * persistent error (a bad tool schema) fails every turn, and a message per turn would flood the recipient.
 */
function reportTurnError(turnId: string, fields: TurnErrorFields, batch: QueuedEvent[]): void {
  const dests = (process.env.GROK_TURN_TIMEOUT_NOTIFY ?? DEFAULT_TIMEOUT_NOTIFY).split(",").map((s) => s.trim()).filter(Boolean);
  const payload = { lane: agentId, turnId, agent: acpAgent, model, status: fields.status, vendor: fields.vendor ?? null,
    err: (fields.err ?? "").slice(0, 2000),
    detail: "A model call failed and the turn produced no answer. Later failures in the same run are logged to bridge.log only.",
    unanswered: batch.map((e) => ({ topic: e.topic, source: e.source ?? null, seq: e.seq ?? null })) };
  if (!signingKey) { log("error", "turn error NOT reported — no signing key yet", { turnId, dests }); return; }
  for (const dest of dests) {
    sendSignedMessage(wireUrl, agentId, signingKey, "bridge.turn.error", payload, dest)
      .then(() => log("info", "bridge.turn.error sent", { to: dest, turnId }))
      .catch((e: unknown) => log("error", "bridge.turn.error send failed", { to: dest, turnId, err: String(e), stack: (e as Error)?.stack }));
  }
}

async function pump(): Promise<void> {
  const batch = gate.take();
  if (!batch) return;
  const note = pendingErrorNote;
  pendingErrorNote = "";
  const text = note + await enrichInjectedPrompt(formatBatch(batch, { dest: agentId }), { cwd: projectDir, log });
  log("info", "injecting turn", { events: batch.length, pending: gate.pending });
  try {
    activeBatch = batch;
    turnStartedMs = Date.now();
    activeTurnId = await grok.startTurn(threadId, text);
  } catch (e) {
    // prompt refused (e.g. a race with an active turn): re-mark idle so the
    // next completion or event retries; never drop the batch silently.
    log("error", "session/prompt failed — requeueing batch", { err: String(e) });
    gate.complete();
    pendingErrorNote = note + pendingErrorNote; // the note rides with the requeued batch
    for (const ev of batch) gate.push(ev);
  }
}

async function main(): Promise<void> {
  const keyPair = await importKeyPair(requireEnv("AGENT_PRIVATE_KEY"));
  signingKey = keyPair.privateKey;
  const rpcSock = process.env.GROK_RPC_SOCK ?? join(stateDir, `${agentId}.rpc.sock`);
  process.env.GROK_RPC_SOCK = rpcSock;
  const hatch = startRpcHatch({
    sockPath: rpcSock,
    url: wireUrl,
    agentId,
    signingKey: keyPair.privateKey,
    log,
  });

  await grok.start();
  const prior = readState();
  const t = await grok.ensureThread(prior?.threadId ?? null);
  threadId = t.threadId;
  writeState(threadId);

  const conn = new WireConnection({
    url: wireUrl,
    agentId,
    agentName,
    keyPair,
    deliver: async ({ raw, channel }) => {
      if (hatch.handleEvent(raw)) return;
      if (SKIP_TOPICS.has(raw.topic)) return;
      // Operator cancel (0.1.5): never a model turn. Reply to the sender with what happened.
      if (isCancelTopic(raw.topic)) {
        const result = decideCancel(raw.source, activeTurnId, process.env.BRIDGE_CONTROL_ALLOW ?? DEFAULT_CONTROL_ALLOW);
        if (result.ok && result.cancelled) grok.cancelTurn(threadId);
        log(result.ok ? "info" : "warn", "bridge.cancel", { from: raw.source, seq: raw.seq, ...result });
        if (raw.source) {
          await sendSignedMessage(wireUrl, agentId, keyPair.privateKey, "bridge.cancel.result",
            { lane: agentId, request_seq: raw.seq ?? null, ...result }, raw.source)
            .catch((e: unknown) => log("error", "bridge.cancel.result send failed", { to: raw.source, err: String(e) }));
        }
        return;
      }
      // Kickoff idempotency (j:1507): the bridge sends the brief as INITIAL_PROMPT AND as bridge.kickoff.
      if (raw.topic === "bridge.kickoff" || raw.topic.endsWith(".bridge.kickoff")) {
        const task = kickoffTaskText(raw.payload);
        if (task === null) {
          // Stated silence: a kickoff we cannot read is delivered as a normal turn AND logged, never skipped quietly.
          log("warn", "bridge.kickoff payload shape unknown — no `task` string found, NOT deduped", { seq: raw.seq, payloadKeys: raw.payload && typeof raw.payload === "object" ? Object.keys(raw.payload as object) : typeof raw.payload });
        } else {
          const rec = readKickoff(stateDir, agentId);
          if (isDuplicateKickoff(task, rec)) { markSuppressed(stateDir, agentId, raw.seq); log("info", "duplicate kickoff suppressed — same brief already delivered", { seq: raw.seq, kickoffId: rec?.kickoffId, deliveredAt: rec?.deliveredAt }); return; }
          log("info", "bridge.kickoff carries a different brief — delivering", { seq: raw.seq, incoming: deriveKickoffId(task), recorded: rec?.kickoffId ?? null, taskLen: task.length });
          recordKickoff(stateDir, agentId, deriveKickoffId(task));
        }
      }
      const ev: QueuedEvent = {
        text: channel.text,
        topic: raw.topic,
        source: raw.source,
        seq: raw.seq,
      };
      if (gate.busy && activeTurnId && shouldSteerInFlight(ev.topic)) {
        try {
          await grok.steerTurn(threadId, activeTurnId, await enrichInjectedPrompt(formatBatch([ev], { dest: agentId }), { cwd: projectDir, log }));
          log("info", "steered deadline event into active turn", { topic: ev.topic, seq: ev.seq, turnId: activeTurnId });
          return;
        } catch (e) {
          // grok has no mid-turn steer (v0) — queue it; grok's prompt queue
          // runs it as the next turn, same net effect.
          log("info", "steer unsupported — queueing deadline event", { topic: ev.topic, seq: ev.seq, err: String(e) });
          if (gate.push(ev)) void pump();
          return;
        }
      }
      if (gate.push(ev)) void pump();
      else log("info", "event queued (turn in flight)", { pending: gate.pending, topic: ev.topic });
    },
    onConnect: (sessionId) => log("info", "wire connected", { sessionId }),
    onDisconnect: () => log("warn", "wire disconnected — reconnecting"),
    onError: (e) => log("error", "wire error", { err: String(e) }),
  });
  // wire-tools retries startup failures internally and forever. Race the connect
  // against a loud periodic warning so a stuck startup (e.g. a 409 registration
  // loop) is visible HERE, never silent.
  const started = conn.start();
  let connected = false;
  void started.then(() => { connected = true; });
  const warn = setInterval(() => {
    if (!connected) {
      log("error", "wire connection NOT ESTABLISHED — wire-tools is retrying internally; check ~/.wire/wire-connection.jsonl (common cause: registration 409 pubkey/encoding mismatch — register the RAW 44-char pubkey)", { waitedMs: 60_000 });
    }
  }, 60_000);
  await started;
  clearInterval(warn);

  const initialPrompt = process.env.INITIAL_PROMPT;
  // AGI-180: the Wire copy (bridge.kickoff) can be replayed during conn.start(), BEFORE this line. The Wire path then
  // recorded and queued it, and pushing INITIAL_PROMPT here delivered the same brief a second time (codex lanes
  // eng222/eng224-4685-api, 2026-10-06; same order here). Skip the push when that brief is already recorded.
  if (initialPrompt && !t.resumed && bootKickoffAlreadyDelivered(initialPrompt, readKickoff(stateDir, agentId))) {
    log("info", "INITIAL_PROMPT not pushed — the same brief already arrived as bridge.kickoff (AGI-180)", { kickoffId: deriveKickoffId(initialPrompt) });
  } else if (initialPrompt && !t.resumed) {
    recordKickoff(stateDir, agentId, deriveKickoffId(initialPrompt)); // the brief is now delivered once; a later bridge.kickoff with the same text is a duplicate (j:1507)
    if (gate.push({ text: initialPrompt, topic: "bridge.boot", source: "grok-wire-bridge", seq: undefined })) void pump();
  }

  log("info", "bridge up", { version: pkg.version, acpAgent, threadId, resumed: t.resumed, projectDir, wireUrl, model, turnTimeout, logFile });
}

// 0.2.1: a default-action signal kills bun WITHOUT running 'exit' listeners, so the ACP child would outlive us.
// Route each one through process.exit, which runs GrokAcpClient's child-kill hook.
for (const [sig, code] of [["SIGTERM", 143], ["SIGHUP", 129], ["SIGINT", 130]] as const) {
  process.on(sig, () => { log("warn", `${sig} — exiting, ACP child goes down with the sidecar`); process.exit(code); });
}

main().catch((e) => {
  log("error", "fatal", { err: String(e?.stack ?? e) });
  process.exit(1);
});
