import { describe, it, expect, afterEach, vi } from "vitest";
import request from "supertest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/backend/server.js";
import { ConfigStore } from "../src/backend/config/ConfigStore.js";
import { ActivityLog } from "../src/backend/activityLog.js";
import { WsHub } from "../src/backend/ws.js";
import { FakeEngine } from "../src/backend/engine/FakeEngine.js";
import type { EngineEvent } from "../src/backend/engine/ScannerEngine.js";
import { TEST_STORM, TEST_STORM_CENTER } from "../src/backend/lightning/testStorm.js";

let dir: string;
function makeApp(display?: Record<string, unknown>) {
  dir = mkdtempSync(join(tmpdir(), "kltest-"));
  if (display) {
    // A partial { display } file fails schema validation (weatherLat/Lon are
    // required), so merge over the store's defaults.
    const base = new ConfigStore(join(dir, "config.json")).load();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ...base, display: { ...base.display, ...display } }));
  }
  const wsHub = new WsHub();
  const sent: EngineEvent[] = [];
  wsHub.broadcast = (e: EngineEvent) => { sent.push(e); };
  const { server } = createServer({
    configStore: new ConfigStore(join(dir, "config.json")), engine: new FakeEngine(),
    activityLog: new ActivityLog(100), wsHub, staticDir: dir,
  });
  return { server, sent };
}
afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });

describe("POST /api/test/lightning", () => {
  it("broadcasts the canned storm, re-based so the first flash blooms within a tick", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
    const { server, sent } = makeApp({ weatherLat: TEST_STORM_CENTER.lat + 1, weatherLon: TEST_STORM_CENTER.lon });
    const res = await request(server).post("/api/test/lightning").send({});
    expect(res.body).toEqual({ ok: true, flashes: TEST_STORM.length });
    const ev = sent.find((e) => e.type === "lightning");
    if (ev?.type !== "lightning") throw new Error("no lightning event");
    expect(ev.flashes).toHaveLength(TEST_STORM.length);
    const first = ev.flashes[0]!;
    expect(first.t).toBe(1_800_000_000_000 - 75_000 + 2_000);   // default replayDelayMs
    expect(first.lat).toBeCloseTo(TEST_STORM[0]![1] + 1, 6);     // shifted onto the QTH
  });

  it("clear sends an empty clear batch", async () => {
    const { server, sent } = makeApp();
    await request(server).post("/api/test/lightning").send({ clear: true });
    expect(sent.find((e) => e.type === "lightning")).toMatchObject({ type: "lightning", flashes: [], clear: true });
  });
});
