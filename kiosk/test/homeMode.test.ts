// Home mode (#385): the scan's channels, sampled with short, even looks, never held, silent.
import { describe, it, expect, afterEach, vi } from "vitest";
import request from "supertest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, toScanConfig } from "../src/backend/server.js";
import { ModeStore } from "../src/backend/modeStore.js";
import { ConfigStore } from "../src/backend/config/ConfigStore.js";
import { ActivityLog } from "../src/backend/activityLog.js";
import { WsHub } from "../src/backend/ws.js";
import { FakeEngine } from "../src/backend/engine/FakeEngine.js";
import { configSchema, defaultConfig, HOME_DWELL_MS, type Config } from "../src/backend/config/schema.js";

const SCAN_FREQ = 145_130_000;
const WX_FREQ = 162_550_000;
const TOR = "EAS: ZCZC-WXR-TOR-029047+0030-1561800-KEAX/NWS-";
const EOM = "EAS: NNNN";

let dir: string;
function makeApp() {
  dir = mkdtempSync(join(tmpdir(), "ksrv-home-"));
  const engine = new FakeEngine();
  const unmutes: Array<[string, number]> = [];
  (engine as unknown as { alertUnmute(id: string, s: number): void }).alertUnmute = (id, s) => unmutes.push([id, s]);
  const sent: Array<{ type: string }> = [];
  const wsHub = new WsHub();
  wsHub.add({ readyState: 1, OPEN: 1, send: (d: string) => sent.push(JSON.parse(d)) });
  const { server } = createServer({
    configStore: new ConfigStore(join(dir, "config.json")), engine, activityLog: new ActivityLog(100),
    wsHub, staticDir: dir, modeStore: new ModeStore(join(dir, "mode.json")),
  });
  return { server, engine, unmutes, sent };
}
afterEach(() => { vi.useRealTimers(); if (dir) rmSync(dir, { recursive: true, force: true }); });

function cfg(): Config {
  const c = defaultConfig();
  c.scan.closeCall = true;
  c.scan.sweepRanges = [{ startHz: 150_000_000, endHz: 152_000_000 }] as never;
  c.scan.autoDwell = { enabled: true };
  c.scan.priorityRevisit = { enabled: true };
  c.scan.groupDwellMs = 3_000;
  c.banks = [{ id: "busy", name: "Busy", dwellWeight: 3 }] as never;
  c.channels = [
    { id: "air", freq: 118_400_000, alphaTag: "Approach", mode: "am", enabled: true, tags: ["air"] },
    { id: "biz", freq: 463_562_500, alphaTag: "Casino", mode: "nfm", enabled: true, priority: true, bankId: "busy" } as never,
  ];
  return c;
}

describe("toScanConfig(home)", () => {
  const scan = toScanConfig(cfg(), "scan");
  const home = toScanConfig(cfg(), "home");

  it("scans the same channels and windows as the scan", () => {
    expect(home.channels.map((c) => c.freq)).toEqual(scan.channels.map((c) => c.freq));
    expect(home.lanesPerGroup).toBe(scan.lanesPerGroup);
    expect(home.sampleRateHz).toBe(scan.sampleRateHz);
    expect(home.windowBandwidthHz).toBe(scan.windowBandwidthHz);
    expect(home.sweepRanges).toEqual(scan.sweepRanges);
    expect(home.closeCall).toBe(scan.closeCall);
    expect(home.knownHz).toEqual(scan.knownHz);
  });

  it("is silent and never holds: every channel audible false, Close Call never speaks", () => {
    expect(scan.channels.some((c) => c.audible !== false)).toBe(true);
    expect(home.channels.every((c) => c.audible === false)).toBe(true);
    expect(home.ccAudibleHz).toEqual([]);
    expect(home.neverHold).toBe(true);
    expect(scan.neverHold).toBeUndefined();
  });

  it("gives every group the same short look: its own dwell, no bank weight, no autoDwell, no revisits", () => {
    expect(home.groupDwellMs).toBe(HOME_DWELL_MS);
    expect(scan.channels.some((c) => c.dwellWeight === 3)).toBe(true);
    expect(home.channels.every((c) => c.dwellWeight === undefined)).toBe(true);
    expect(home.autoDwell?.enabled).toBe(false);
    expect(home.priorityRevisit?.enabled).toBe(false);
  });

  it("config.scan.homeDwellMs sets the look, from 650 ms up", () => {
    const c = cfg();
    c.scan.homeDwellMs = 1_500;
    expect(toScanConfig(c, "home").groupDwellMs).toBe(1_500);
    const parse = (ms: number) => configSchema.parse({ ...defaultConfig(), scan: { ...defaultConfig().scan, homeDwellMs: ms } });
    expect(parse(650).scan.homeDwellMs).toBe(650);
    expect(() => parse(600)).toThrow();
  });
});

describe("POST /api/mode home", () => {
  async function setup() {
    const app = makeApp();
    await request(app.server).post("/api/channels").send({ freq: SCAN_FREQ, alphaTag: "SCAN", mode: "nfm", enabled: true, tags: ["ham"] });
    await request(app.server).put("/api/weather-channel").send({ freq: WX_FREQ, alphaTag: "NWR", mode: "nfm", enabled: true });
    await request(app.server).post("/api/scan/start");
    return app;
  }

  it("is a retune, not a restart, both ways, and status says home", async () => {
    const { server, engine } = await setup();
    const starts = engine.starts.length;
    const res = await request(server).post("/api/mode").send({ mode: "home" });
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe("home");
    expect(engine.retunes.at(-1)?.neverHold).toBe(true);
    expect((await request(server).get("/api/status")).body.mode).toBe("home");
    await request(server).post("/api/mode").send({ mode: "scan" });
    expect(engine.retunes.at(-1)?.neverHold).toBeUndefined();
    expect(engine.starts.length).toBe(starts);
  });

  it("an alert hit shows the banner but never opens the speaker", async () => {
    const { server, engine, unmutes, sent } = await setup();
    const ch = { id: "al1", freq: 155_475_000, alphaTag: "Watched Tac", mode: "nfm" as const, enabled: true, audible: false, alert: true };
    await request(server).post("/api/channels").send(ch).expect(201);
    const saved = (await request(server).get("/api/channels")).body.find((c: { freq: number }) => c.freq === ch.freq);
    await request(server).post("/api/mode").send({ mode: "home" });
    engine.emitActive(saved);
    expect(sent.some((m) => m.type === "alert")).toBe(true);
    expect(unmutes).toEqual([]);
  });

  it("a SAME alert still breaks in, then returns to home", async () => {
    const { server, engine } = await setup();
    await request(server).post("/api/mode").send({ mode: "home" });
    vi.useFakeTimers();
    engine.emitSame(TOR);
    expect(engine.retunes.at(-1)?.channels.map((c) => c.freq)).toEqual([WX_FREQ]);
    engine.emitSame(EOM);
    vi.advanceTimersByTime(9_000);
    expect(engine.retunes.at(-1)?.neverHold).toBe(true);
    vi.useRealTimers();
    expect((await request(server).get("/api/status")).body.mode).toBe("home");
  });

  it("survives a restart", async () => {
    const { server } = await setup();
    await request(server).post("/api/mode").send({ mode: "home" });
    expect(new ModeStore(join(dir, "mode.json")).load().mode).toBe("home");
  });
});

import { zoomFor } from "../src/frontend/dashboard/zoom.js";
import { cornerView, type CornerInput } from "../src/frontend/dashboard/cornerView.js";
import { modeKeyTarget } from "../src/frontend/admin/radio.js";

const cornerBase: CornerInput = {
  warmed: true, warmupPhase: null, warmupStep: 0, warmupOf: 4, error: null, engineState: "running",
  nowPlaying: null, tunedHz: 160_900_000, scanCount: 41, muted: false, mode: "scan", breakIn: false,
};

describe("home on the wall and in the admin", () => {
  it("zooms to and from HF like the scan (home draws the city map for now)", () => {
    expect(zoomFor("home", "hf", false, true)).toBe("out");
    expect(zoomFor("hf", "home", false, true)).toBe("in");
  });
  it("the pill says Home", () => {
    expect(cornerView({ ...cornerBase, mode: "home" }).word).toBe("Home");
  });
  it("the Home key goes home, and back to the scan from home", () => {
    expect(modeKeyTarget("scan", "home")).toBe("home");
    expect(modeKeyTarget("cb", "home")).toBe("home");
    expect(modeKeyTarget("home", "home")).toBe("scan");
  });
});
