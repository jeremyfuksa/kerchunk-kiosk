import { describe, it, expect, afterEach, vi } from "vitest";
import request from "supertest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/backend/server.js";
import { ConfigStore } from "../src/backend/config/ConfigStore.js";
import { ActivityLog } from "../src/backend/activityLog.js";
import { WsHub } from "../src/backend/ws.js";
import { FakeEngine } from "../src/backend/engine/FakeEngine.js";

// The hardware mixer, recorded instead of run.
const mixer = vi.hoisted(() => ({ muted: [] as boolean[] }));
vi.mock("../src/backend/audio.js", async (orig) => ({
  ...(await orig<typeof import("../src/backend/audio.js")>()),
  setMuted: async (m: boolean) => { mixer.muted.push(m); },
  setVolume: async () => {},
}));

const TOR = "EAS: ZCZC-WXR-TOR-029047+0030-1561800-KEAX/NWS-";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeApp(opts: { playing?: boolean } = {}) {
  dir = mkdtempSync(join(tmpdir(), "ksrv-airplay-"));
  const blocked: boolean[] = [];
  const calls: string[] = [];
  const airplay = {
    apply: async () => { calls.push("apply"); },
    setBlocked: async (b: boolean) => { blocked.push(b); },
    onPlay: async () => { calls.push("play"); return true; },
    onStop: async () => { calls.push("stop"); },
    status: () => ({ enabled: true, name: "Kerchunk", running: true, playing: opts.playing ?? false, blocked: false }),
    volumeBoostDb: () => 0,
    overridesMute: () => opts.playing ?? false,
    art: () => ({ bytes: Buffer.from([0xff, 0xd8, 0xff, 1]), type: "image/jpeg" }),
  };
  const engine = new FakeEngine();
  const { server } = createServer({
    configStore: new ConfigStore(join(dir, "config.json")), engine, activityLog: new ActivityLog(100),
    wsHub: new WsHub(), staticDir: dir, airplay,
  });
  return { server, engine, blocked, calls };
}

describe("AirPlay routes and the weather rule", () => {
  it("the scanner's mute saves but leaves the card unmuted while AirPlay plays", async () => {
    mixer.muted.length = 0;
    const { server } = makeApp({ playing: true });
    expect((await request(server).post("/api/audio/mute").send({ muted: true })).body).toEqual({ muted: true });
    expect((await request(server).get("/api/config")).body.audio.muted).toBe(true);
    expect(mixer.muted).toEqual([false]);
  });

  it("the scanner's mute reaches the card when AirPlay isn't playing", async () => {
    mixer.muted.length = 0;
    const { server } = makeApp();
    await request(server).post("/api/audio/mute").send({ muted: true });
    expect(mixer.muted).toEqual([true]);
  });

  it("the play and stop hooks reach the receiver", async () => {
    const { server, calls } = makeApp();
    expect((await request(server).post("/api/airplay/play")).status).toBe(200);
    expect((await request(server).post("/api/airplay/stop")).status).toBe(200);
    expect(calls).toEqual(["play", "stop"]);
    expect((await request(server).get("/api/airplay")).body).toMatchObject({ enabled: true });
    const art = await request(server).get("/api/airplay/art?n=1");
    expect(art.status).toBe(200);
    expect(art.headers["content-type"]).toBe("image/jpeg");
  });

  it("a SAME break-in blocks AirPlay and the revert unblocks it", async () => {
    const { server, engine, blocked } = makeApp();
    await request(server).post("/api/channels").send({ freq: 145_130_000, alphaTag: "SCAN", mode: "nfm", enabled: true });
    await request(server).put("/api/weather-channel").send({ freq: 162_550_000, alphaTag: "NWR", mode: "nfm", enabled: true });
    await request(server).post("/api/scan/start");
    expect(blocked.at(-1)).toBe(false);
    engine.emitSame(TOR);
    expect(blocked.at(-1)).toBe(true);
    await request(server).post("/api/mode").send({ mode: "scan" });
    expect(blocked.at(-1)).toBe(false);
  });

  it("choosing weather mode blocks it too", async () => {
    const { server, blocked } = makeApp();
    await request(server).put("/api/weather-channel").send({ freq: 162_550_000, alphaTag: "NWR", mode: "nfm", enabled: true });
    await request(server).post("/api/mode").send({ mode: "weather" });
    expect(blocked.at(-1)).toBe(true);
  });

  it("a config save re-applies the receiver", async () => {
    const { server, calls } = makeApp();
    const cfg = (await request(server).get("/api/config")).body;
    await request(server).put("/api/config").send({ ...cfg, airplay: { enabled: true, name: "Kerchunk", niceness: 19, volumeRangeDb: 30, gainDb: 8 } });
    expect(calls).toContain("apply");
  });
});
