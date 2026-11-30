import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createConnection } from "net";
import { startRpcHatch } from "./rpc-hatch";

// The hatch signs with sendSignedMessage; a fetch stub counts sends without a broker.
test("half-closed client (nc style) gets nothing sent; an open client still is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grok-rpc-"));
  const sock = join(dir, "rpc.sock");
  const key = (await crypto.subtle.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"])) as CryptoKeyPair;
  let sends = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { sends++; return new Response("{}", { status: 200 }); }) as any;
  const hatch = startRpcHatch({ sockPath: sock, url: "http://127.0.0.1:1", agentId: "t", signingKey: key.privateKey, log: () => {} });
  try {
    await new Promise((r) => setTimeout(r, 50));
    const line = JSON.stringify({ dest: "crew-svc@x", method: "crew.ping", timeoutMs: 200 }) + "\n";
    await new Promise<void>((res) => { const c = createConnection(sock); c.on("connect", () => c.end(line)); c.on("close", () => res()); c.on("error", () => res()); });
    const nc = Bun.spawn(["nc", "-U", sock], { stdin: new TextEncoder().encode(line), stdout: "pipe" });
    expect(await new Response(nc.stdout).text()).toBe("");
    await new Promise((r) => setTimeout(r, 300));
    expect(sends).toBe(0);
    const out = await new Promise<string>((res) => { const c = createConnection(sock); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.end(); res(b); } }); c.on("connect", () => c.write(line)); });
    expect(sends).toBe(1);
    expect(JSON.parse(out).error).toContain("timed out");
  } finally {
    globalThis.fetch = realFetch; hatch.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses destinations and methods outside the Codex hatch's list before any send", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grok-rpc-"));
  const sock = join(dir, "rpc.sock");
  const key = (await crypto.subtle.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"])) as CryptoKeyPair;
  let sends = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { sends++; return new Response("{}", { status: 200 }); }) as any;
  const hatch = startRpcHatch({ sockPath: sock, url: "http://127.0.0.1:1", agentId: "t", signingKey: key.privateKey, log: () => {} });
  const call = (msg: unknown) => new Promise<any>((res) => { const c = createConnection(sock); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.end(); res(JSON.parse(b)); } }); c.on("connect", () => c.write(JSON.stringify(msg) + "\n")); });
  try {
    await new Promise((r) => setTimeout(r, 50));
    for (const msg of [{ dest: "brioche", method: "crew.ping" }, { dest: "crew-svc@x", method: "shell.exec" }, { dest: "github-review-broker@x", method: "github.pr_comment" }]) {
      const out = await call({ ...msg, timeoutMs: 200 });
      expect(out.ok).toBe(false);
      expect(out.error).toContain("not allowed");
    }
    expect(sends).toBe(0);
    for (const msg of [{ dest: "crew-svc@patisserie", method: "crew.agent_spawn" }, { dest: "github-review-broker@patisserie", method: "github.coderabbit_full_review" }]) {
      expect((await call({ ...msg, timeoutMs: 200 })).error).toContain("timed out");
    }
    expect(sends).toBe(2);
  } finally {
    globalThis.fetch = realFetch; hatch.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("socket is owner-only (0600): bridge-spawn.ts refuses any other mode (ENG-6099)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grok-rpc-"));
  const sock = join(dir, "rpc.sock");
  const key = (await crypto.subtle.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"])) as CryptoKeyPair;
  const before = process.umask();
  const hatch = startRpcHatch({ sockPath: sock, url: "http://127.0.0.1:1", agentId: "t", signingKey: key.privateKey, log: () => {} });
  try {
    await new Promise((r) => setTimeout(r, 50));
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(process.umask()).toBe(before);
  } finally { hatch.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("umask is restored synchronously: a child spawned right after start must not inherit 0177 (0.2.6)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grok-rpc-"));
  const sock = join(dir, "rpc.sock");
  const key = (await crypto.subtle.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"])) as CryptoKeyPair;
  const before = process.umask();
  const hatch = startRpcHatch({ sockPath: sock, url: "http://127.0.0.1:1", agentId: "t", signingKey: key.privateKey, log: () => {} });
  try {
    // No await before this check: the 0.2.5 bug held 0177 until the async listen callback ran.
    expect(process.umask()).toBe(before);
    await new Promise((r) => setTimeout(r, 50));
    expect(statSync(sock).mode & 0o777).toBe(0o600);
  } finally { hatch.close(); rmSync(dir, { recursive: true, force: true }); }
});
