// The latch through the server (#386): GET /api/signals and the WS changes.
import { describe, it, expect, afterEach } from "vitest";
import request from "supertest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/backend/server.js";
import { ConfigStore } from "../src/backend/config/ConfigStore.js";
import { ActivityLog } from "../src/backend/activityLog.js";
import { WsHub } from "../src/backend/ws.js";
import { FakeEngine } from "../src/backend/engine/FakeEngine.js";
import { configSchema, defaultConfig } from "../src/backend/config/schema.js";

let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function makeApp() {
  dir = mkdtempSync(join(tmpdir(), "ksrv-latch-"));
  const engine = new FakeEngine();
  const sent: Array<{ type: string; [k: string]: unknown }> = [];
  const wsHub = new WsHub();
  wsHub.add({ readyState: 1, OPEN: 1, send: (d: string) => sent.push(JSON.parse(d)) });
  const { server } = createServer({
    configStore: new ConfigStore(join(dir, "config.json")), engine, activityLog: new ActivityLog(100), wsHub, staticDir: dir,
  });
  return { server, engine, sent };
}

describe("GET /api/signals", () => {
  it("serves what is latched, and the WS carries each change", async () => {
    const { server, engine, sent } = makeApp();
    const ch = { id: "a", freq: 462_675_000, alphaTag: "GMRS 20", mode: "nfm" as const, enabled: true, tags: ["gmrs"] };
    expect((await request(server).get("/api/signals")).body.signals).toEqual([]);
    engine.emitActive(ch);
    const snap = (await request(server).get("/api/signals")).body;
    expect(snap.signals).toHaveLength(1);
    expect(snap.signals[0]).toMatchObject({ id: "a", freq: 462_675_000, radio: "city", state: "live", looksConfirmed: 1 });
    expect(sent.find((m) => m.type === "latch")).toMatchObject({ signal: { id: "a", state: "live" } });
    engine.emitRelease("a");
    expect((await request(server).get("/api/signals")).body.signals).toEqual([]);
    expect(sent.find((m) => m.type === "latchEnd")).toMatchObject({ id: "a", reason: "ended" });
  });

  it("config.latch knobs validate", () => {
    const parse = (latch: unknown) => configSchema.parse({ ...defaultConfig(), latch });
    expect(parse({ missesToClose: 3 }).latch?.missesToClose).toBe(3);
    expect(() => parse({ missesToClose: 0 })).toThrow();
    expect(parse(undefined).latch).toBeUndefined();
  });
});
