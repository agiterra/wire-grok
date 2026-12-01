import { expect, test } from "bun:test";
import { TurnCtx } from "./turn-ctx";

const upd = (used: unknown, size?: unknown) => ({ update: { sessionUpdate: "usage_update", used, size } });

test("a turn with a usage_update logs that reading", () => {
  const t = new TurnCtx();
  t.observe("session/update", upd(49515, 1048576));
  expect(t.take()).toEqual({ used: 49515, size: 1048576 });
});

test("a turn WITHOUT a usage_update logs null, never the previous turn's number (Pretzel 361509 repeat)", () => {
  const t = new TurnCtx();
  t.observe("session/update", upd(361509, 1048576));
  expect(t.take()).toEqual({ used: 361509, size: 1048576 });
  expect(t.take()).toBeNull();
});

test("the LAST usage_update inside a turn wins", () => {
  const t = new TurnCtx();
  t.observe("session/update", upd(100, 1048576));
  t.observe("session/update", upd(200, 1048576));
  expect(t.take()).toEqual({ used: 200, size: 1048576 });
});

test("non-usage updates, other methods and a non-numeric used are ignored; missing size is null", () => {
  const t = new TurnCtx();
  t.observe("session/update", { update: { sessionUpdate: "agent_message_chunk" } });
  t.observe("turn/completed", upd(5));
  t.observe("session/update", upd("7"));
  t.observe("session/update", null);
  expect(t.take()).toBeNull();
  t.observe("session/update", upd(9));
  expect(t.take()).toEqual({ used: 9, size: null });
});
