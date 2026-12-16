import { cbChannels, cbDefaultChannels } from "../src/backend/config/cb.js";
import { describe, it, expect, beforeAll } from "vitest";
import { initialState, reduce } from "../src/frontend/dashboard/dashboard.js";
import { join } from "node:path";
import { chmodSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { READY_PROVEN_MS, WidebandEngine } from "../src/backend/engine/WidebandEngine.js";
import type { ScanConfig, EngineEvent } from "../src/backend/engine/ScannerEngine.js";
import type { Channel } from "../src/backend/config/schema.js";

const FAKE = join(__dirname, "fakes", "fake-wideband-helper.sh");

beforeAll(() => {
  chmodSync(FAKE, 0o755);
});

function ch(freq: number, over: Partial<Channel> = {}): Channel {
  return { id: `c${freq}`, freq, alphaTag: String(freq), mode: "nfm", enabled: true, ...over };
}

// Two groups ~300 MHz apart (VHF pair + one UHF), the operator's real shape.
const VHF_A = ch(146_790_000);
const VHF_B = ch(147_330_000);
const UHF = ch(464_175_000);

function cfg(channels: Channel[], over: Partial<ScanConfig> = {}): ScanConfig {
  return {
    channels, sampleRate: 12000, squelchLevel: 1800, dwellMs: 2000,
    gain: "auto", audioSink: "test-sink", windowBandwidthHz: 2_000_000, ...over,
  };
}

function tmpFile(name: string): string {
  return join(mkdtempSync(join(tmpdir(), "wb-")), name);
}

function lines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.length > 0);
}

async function waitFor(pred: () => boolean, timeoutMs: number, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return pred();
}

function makeEngine(env: Record<string, string>, over: Record<string, unknown> = {}) {
  const events: EngineEvent[] = [];
  const engine = new WidebandEngine({
    helperCmd: [FAKE],
    helperEnv: env,
    restartDelayMs: 50,
    groupDwellMs: 100,
    ...over,
  });
  engine.on((ev) => events.push(ev));
  return { engine, events };
}

describe("WidebandEngine", () => {
  it("spawns the helper ONCE and group-hops by tune commands, never respawning", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B, UHF]));
    await waitFor(() => lines(tunes).length >= 3, 2000);
    await engine.stop();
    // The no-thrash regression: many hops, exactly one helper process ever.
    expect(lines(args)).toHaveLength(1);
    expect(lines(tunes).length).toBeGreaterThanOrEqual(3);
  });

  it("first tune carries the group's channels and midpoint center", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B, UHF]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    expect(first.centerHz).toBe((146_790_000 + 147_330_000) / 2);
    expect(first.channels.map((c: { id: string }) => c.id)).toEqual([VHF_A.id, VHF_B.id]);
    expect(first.channels.map((c: { freqHz: number }) => c.freqHz)).toEqual([VHF_A.freq, VHF_B.freq]);
  });

  it("offsets the tune center off the channel (single-channel weather radio)", async () => {
    const tunes = tmpFile("tunes");
    const wx = ch(162_550_000);
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes }, { centerOffsetHz: 60_000 });
    await engine.start(cfg([wx]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    // RTL tunes 60 kHz above the channel so 162.55 sits off the DC spike...
    expect(first.centerHz).toBe(162_550_000 + 60_000);
    // ...while the channel freq is unchanged (the helper derives a -60 kHz lane offset).
    expect(first.channels[0].freqHz).toBe(162_550_000);
  });

  it("helper open => active (full Channel) + signal", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${VHF_A.id}","db":-12}`,
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => events.some((e) => e.type === "active"), 1000);
    await engine.stop();
    const active = events.find((e) => e.type === "active");
    expect(active && active.type === "active" && active.channel).toEqual(VHF_A);
    expect(events.some((e) => e.type === "signal")).toBe(true);
  });

  it("helper txstat => one JSONL line (t + freqHz added), never an EngineEvent", async () => {
    const path = tmpFile("txstats.jsonl");
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: [
        `{"ev":"txstat","id":"${VHF_A.id}","mode":"fm","opened":true,"polls":57,"quietP10":-21.5,"quietP50":-18.2,"quietP90":-12.0,"aboveFloorP50":19.4,"offsetHz":-41.5}`,
        `{"ev":"txstat","id":"cc_463562500","mode":"fm","opened":false,"polls":12,"aboveFloorP50":11.1}`,
        `{"ev":"txstat","id":"nope","mode":"am","opened":false,"polls":30,"quietP50":-2.5,"quietP10":-3,"quietP90":-1,"aboveFloorP50":9.5}`,
      ].join("\n"),
    }, { txStatsPath: path });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => lines(path).length >= 3, 2000);
    await engine.stop();
    await engine.flushTxStats();
    const recs = lines(path).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(recs).toHaveLength(3);
    expect(recs[0]).toMatchObject({
      id: VHF_A.id, freqHz: VHF_A.freq, mode: "fm", opened: true, polls: 57,
      quietP10: -21.5, quietP50: -18.2, quietP90: -12.0, aboveFloorP50: 19.4, offsetHz: -41.5,
    });
    expect(Number.isNaN(Date.parse(recs[0]!.t as string))).toBe(false);
    expect(recs[1]).toMatchObject({ id: "cc_463562500", freqHz: 463_562_500, opened: false });
    expect(recs[1]).not.toHaveProperty("quietP50");
    expect(recs[2]).toMatchObject({ id: "nope", mode: "am" });
    expect(recs[2]).not.toHaveProperty("freqHz");              // unknown id: no freq
    expect(events.some((e) => (e.type as string) === "txstat")).toBe(false);
  });

  it("txstat without txStatsPath is ignored", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"txstat","id":"${VHF_A.id}","mode":"fm","opened":true,"polls":20}`,
    });
    await engine.start(cfg([VHF_A]));
    await new Promise((r) => setTimeout(r, 200));
    await engine.stop();
    expect(events.some((e) => (e.type as string) === "txstat")).toBe(false);
  });

  it("helper close of the last open channel => idle", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: [
        `{"ev":"open","id":"${VHF_A.id}","db":-12}`,
        "sleep:100",
        `{"ev":"close","id":"${VHF_A.id}"}`,
      ].join("\n"),
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => events.some((e) => e.type === "idle"), 1000);
    await engine.stop();
    const types = events.map((e) => e.type);
    expect(types.indexOf("idle")).toBeGreaterThan(types.indexOf("active"));
  });

  it("hold-through: never tunes away while a channel is open", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${VHF_A.id}","db":-10}`, // opens, never closes
    });
    await engine.start(cfg([VHF_A, VHF_B, UHF]));
    // Hold-through engages once the engine PROCESSES the open (which also emits
    // a "signal" carrying the open's db). Gate on that instead of a fixed sleep,
    // so the assertion never races the fake helper's open-event latency against
    // the dwell. ("active" is group-scoped and may not fire if a hop already
    // happened, so it's unreliable here; "signal" fires on any open.)
    const sawOpen = await waitFor(() => events.some((e) => e.type === "signal"), 1000);
    expect(sawOpen).toBe(true);
    const tunesAtHold = lines(tunes).length;
    await new Promise((r) => setTimeout(r, 400)); // 4x the dwell — ample chance to (wrongly) hop
    await engine.stop();
    expect(lines(tunes)).toHaveLength(tunesAtHold); // held: no further hop while open
  });

  it("an open on a SILENT channel does not hold the rotation", async () => {
    // The muted-business-channel wedge: a 463 MHz lane the operator has muted
    // read open continuously and parked the scanner for the whole max-hold cap,
    // producing minutes of silence that sound like a lockup. A channel nobody
    // can hear has no claim on the radio.
    const tunes = tmpFile("tunes");
    const muted = ch(146_790_000, { audible: false });
    // A 1 s dwell gives the fake's scripted open time to land while its group
    // is still tuned: on a loaded CI runner the helper's subshell can take
    // longer than the 100 ms default, and an open that arrives after the hop
    // is (correctly) dropped as stale — which left this test flaky.
    const { engine, events } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${muted.id}","db":-10}`, // opens, never closes
    }, { groupDwellMs: 1000 });
    await engine.start(cfg([muted, VHF_B, UHF]));
    const accepted = await waitFor(
      () => events.some((e) => e.type === "active" && e.channel.id === muted.id), 1000);
    expect(accepted).toBe(true);
    const tunesAtOpen = lines(tunes).length;
    // Default maxHoldMs is 180 s — if the mute is ignored, nothing hops here.
    const hopped = await waitFor(() => lines(tunes).length > tunesAtOpen, 2500);
    await engine.stop();
    expect(hopped).toBe(true);
  });

  it("an alert pull-in on a SILENT channel holds the window for the alert hold", async () => {
    // alertUnmute opens the speaker in the helper; the engine must treat the
    // channel as audible for that hold or the scanner hops mid-alert.
    const run = async (unmute: boolean): Promise<boolean> => {
      const tunes = tmpFile("tunes");
      const muted = ch(146_790_000, { audible: false });
      const { engine, events } = makeEngine({
        FAKE_WB_TUNES_FILE: tunes,
        FAKE_WB_SCRIPT: `{"ev":"open","id":"${muted.id}","db":-10}`,
      }, { groupDwellMs: 1000 });
      await engine.start(cfg([muted, VHF_B, UHF]));
      await waitFor(() => events.some((e) => e.type === "active" && e.channel.id === muted.id), 1000);
      if (unmute) engine.alertUnmute(muted.id, 5);
      const tunesAtOpen = lines(tunes).length;
      const hopped = await waitFor(() => lines(tunes).length > tunesAtOpen, 2500);
      await engine.stop();
      return hopped;
    };
    expect(await run(false)).toBe(true);
    expect(await run(true)).toBe(false);
  });

  describe("home: neverHold (#385)", () => {
    // Gaps between hops, from the engine's own "tuned" events.
    const gaps = (events: EngineEvent[]): number[] => {
      const ts = events.filter((e) => e.type === "tuned").map((e) => e.ts);
      return ts.slice(1).map((t, i) => t - ts[i]!);
    };
    const run = async (script: string | null, over: Partial<ScanConfig>): Promise<number[]> => {
      const env: Record<string, string> = {};
      if (script) env.FAKE_WB_SCRIPT = script;
      const { engine, events } = makeEngine(env, { groupDwellMs: 300 });
      await engine.start(cfg([VHF_A, VHF_B, UHF], over));
      await new Promise((r) => setTimeout(r, 2_200));
      await engine.stop();
      return gaps(events).slice(1);   // the first look includes the spawn
    };

    it("a continuously open channel does not change how long any group gets", async () => {
      const stuck = `{"ev":"open","id":"${VHF_A.id}","db":-10}`;   // opens, never closes
      const quiet = await run(null, { neverHold: true });
      const open = await run(stuck, { neverHold: true });
      const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
      expect(quiet.length).toBeGreaterThanOrEqual(3);
      expect(open.length).toBeGreaterThanOrEqual(3);
      expect(Math.abs(mean(open) - mean(quiet))).toBeLessThan(120);
      // Without neverHold the same open holds its group: far fewer hops.
      const held = await run(stuck, {});
      expect(held.length).toBeLessThan(open.length);
    }, 15_000);

    it("ignores an alert pull-in: the window still hops", async () => {
      const tunes = tmpFile("tunes");
      const muted = ch(146_790_000, { audible: false });
      const { engine, events } = makeEngine({
        FAKE_WB_TUNES_FILE: tunes,
        FAKE_WB_SCRIPT: `{"ev":"open","id":"${muted.id}","db":-10}`,
      }, { groupDwellMs: 1000 });
      await engine.start(cfg([muted, VHF_B, UHF], { neverHold: true }));
      await waitFor(() => events.some((e) => e.type === "active" && e.channel.id === muted.id), 1000);
      engine.alertUnmute(muted.id, 5);
      const tunesAtOpen = lines(tunes).length;
      const hopped = await waitFor(() => lines(tunes).length > tunesAtOpen, 2500);
      await engine.stop();
      expect(hopped).toBe(true);
      expect(lines(tunes).join("\n")).not.toContain("alert_unmute");
    });
  });

  it("scanCoverage: a muted open records quiet, never silent", async () => {
    const tunes = tmpFile("tunes");
    const muted = ch(146_790_000, { audible: false });
    const { engine, events } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${muted.id}","db":-10}`,
    }, { groupDwellMs: 300 });
    await engine.start(cfg([muted, VHF_B, UHF]));
    await waitFor(() => events.some((e) => e.type === "active" && e.channel.id === muted.id), 1000);
    const start = lines(tunes).length;
    await waitFor(() => lines(tunes).length > start + 1, 2500);
    const cov = engine.scanCoverage();
    await engine.stop();
    expect(cov.silent).toBe(0);
    expect(cov.quiet).toBeGreaterThan(0);
  });

  it("an open for an id outside the current group (stale, after a hop) is dropped, not held", async () => {
    // The helper can have an old group's "open" in the pipe when a hop's tune
    // goes out; sendTune has already cleared openIds, and an id the current
    // group doesn't know used to count as audible (like a Close Call lane) —
    // a phantom open that parked the scanner, silent, for the max-hold cap.
    const tunes = tmpFile("tunes");
    const { engine, events } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: `{"ev":"open","id":"c999000000","db":-10}`, // in no group, never closes
    });
    await engine.start(cfg([VHF_A, VHF_B, UHF]));
    const kept = await waitFor(() => lines(tunes).length >= 8, 3000);
    await engine.stop();
    expect(kept).toBe(true);
    expect(events.some((e) => e.type === "signal")).toBe(false);
  });

  it("holds when an audible channel is open alongside a muted one", async () => {
    const tunes = tmpFile("tunes");
    const muted = ch(146_790_000, { audible: false });
    const { engine, events } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: [
        `{"ev":"open","id":"${muted.id}","db":-10}`,
        `{"ev":"open","id":"${VHF_B.id}","db":-10}`,
      ].join("\n"),
    });
    await engine.start(cfg([muted, VHF_B, UHF]));
    const sawBoth = await waitFor(
      () => events.filter((e) => e.type === "signal").length >= 2, 1000);
    expect(sawBoth).toBe(true);
    const tunesAtHold = lines(tunes).length;
    await new Promise((r) => setTimeout(r, 400)); // 4x the dwell
    await engine.stop();
    expect(lines(tunes)).toHaveLength(tunesAtHold); // the audible open still holds
  });

  it("an unknown (Close Call) open still holds — CC hits are audible", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: `{"ev":"open","id":"cc_463562500","db":-10}`,
    });
    await engine.start(cfg([VHF_A, VHF_B, UHF]));
    const sawOpen = await waitFor(() => events.some((e) => e.type === "signal"), 1000);
    expect(sawOpen).toBe(true);
    const tunesAtHold = lines(tunes).length;
    await new Promise((r) => setTimeout(r, 400));
    await engine.stop();
    expect(lines(tunes)).toHaveLength(tunesAtHold);
  });

  it("resumes hopping after the held channel closes", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: [
        `{"ev":"open","id":"${VHF_A.id}","db":-10}`,
        "sleep:150",
        `{"ev":"close","id":"${VHF_A.id}"}`,
      ].join("\n"),
    });
    await engine.start(cfg([VHF_A, VHF_B, UHF]));
    const hopped = await waitFor(() => lines(tunes).length >= 2, 2000);
    await engine.stop();
    expect(hopped).toBe(true);
  });

  it("max-hold cap: forces a hop past a lane stuck open past maxHoldMs", async () => {
    const tunes = tmpFile("tunes");
    const logs: string[] = [];
    const { engine, events } = makeEngine(
      {
        FAKE_WB_TUNES_FILE: tunes,
        FAKE_WB_SCRIPT: `{"ev":"open","id":"${VHF_A.id}","db":-10}`, // opens, never closes (dropped close)
      },
      { maxHoldMs: 300, log: (m: string) => logs.push(m) },
    );
    await engine.start(cfg([VHF_A, VHF_B, UHF]));
    const sawOpen = await waitFor(() => events.some((e) => e.type === "signal"), 1000);
    expect(sawOpen).toBe(true);
    const tunesAtHold = lines(tunes).length;
    // Past the cap: hold-through must give up on the stuck lane so the sweep resumes.
    const resumed = await waitFor(() => lines(tunes).length > tunesAtHold, 2000);
    await engine.stop();
    expect(resumed).toBe(true);
    expect(logs.some((m) => m.includes("max-hold"))).toBe(true);
  });

  it("the latch's view (#386): a hop's release says hop, an active carries the open's dB", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events } = makeEngine(
      { FAKE_WB_TUNES_FILE: tunes, FAKE_WB_SCRIPT: `{"ev":"open","id":"${VHF_A.id}","db":-11.5}` },   // never closes
      { groupDwellMs: 300 },
    );
    await engine.start(cfg([VHF_A, VHF_B, UHF], { neverHold: true }));
    const released = await waitFor(() => events.some((e) => e.type === "release" && e.channelId === VHF_A.id), 2_000);
    await engine.stop();
    expect(released).toBe(true);
    const active = events.find((e) => e.type === "active" && e.channel.id === VHF_A.id);
    expect(active && active.type === "active" ? active.db : undefined).toBe(-11.5);
    const rel = events.find((e) => e.type === "release" && e.channelId === VHF_A.id);
    expect(rel && rel.type === "release" ? rel.reason : undefined).toBe("hop");
  });

  it("a single group never hops", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B])); // one group
    await new Promise((r) => setTimeout(r, 400));
    await engine.stop();
    expect(lines(tunes)).toHaveLength(1);
  });

  it("zero enabled channels => running with no helper", async () => {
    const args = tmpFile("args");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
    await engine.start(cfg([ch(146_790_000, { enabled: false })]));
    expect(engine.state).toBe("running");
    await new Promise((r) => setTimeout(r, 100));
    await engine.stop();
    expect(lines(args)).toHaveLength(0);
  });

  it("helper crash => HELPER_EXITED error, then respawn after the delay", async () => {
    const args = tmpFile("args");
    const { engine, events } = makeEngine(
      { FAKE_WB_ARGS_FILE: args, FAKE_WB_MODE: "crash" },
      { autoRestart: true },
    );
    await engine.start(cfg([VHF_A]));
    await waitFor(() => events.some((e) => e.type === "error"), 3000);
    await engine.stop();
    const err = events.find((e) => e.type === "error");
    expect(err && err.type === "error" && err.code).toBe("HELPER_EXITED");
    expect(lines(args).length).toBeGreaterThanOrEqual(2);
  });

  it("the FIRST exit is a soft restart (status starting), error only on repeat", async () => {
    // Operator-reported: a rapid bank toggle shows a scary red error for a
    // race that self-heals in ~1s. One failed spawn is expected during
    // reconfiguration; only repetition means something is wrong.
    const args = tmpFile("args");
    const { engine, events } = makeEngine(
      { FAKE_WB_ARGS_FILE: args, FAKE_WB_MODE: "crash" },
      { autoRestart: true },
    );
    await engine.start(cfg([VHF_A]));
    await waitFor(() => events.some((e) => e.type === "error"), 3000);
    await engine.stop();
    const firstErrorIdx = events.findIndex((e) => e.type === "error");
    // a soft status:starting precedes the first hard error
    const before = events.slice(0, firstErrorIdx);
    expect(before.some((e) => e.type === "status" && e.state === "starting")).toBe(true);
    // and the error only fired once a SECOND spawn attempt had failed
    expect(lines(args).length).toBeGreaterThanOrEqual(2);
  });

  it("device-open failure => NO_DEVICE error code", async () => {
    const { engine, events } = makeEngine(
      { FAKE_WB_MODE: "nodevice" },
      { autoRestart: false },
    );
    await engine.start(cfg([VHF_A]));
    await waitFor(() => events.some((e) => e.type === "error"), 1000);
    await engine.stop();
    const err = events.find((e) => e.type === "error");
    expect(err && err.type === "error" && err.code).toBe("NO_DEVICE");
  });

  it("backs off exponentially between failed respawns", async () => {
    // A helper that can't open its device died and respawned ~1.4x/sec for two
    // and a half minutes on the appliance (weather SDR absent at boot). On a
    // box running close to its thermal trip, a 1 Hz respawn loop is a real
    // hazard, not just log spam.
    const logs: string[] = [];
    const { engine } = makeEngine(
      { FAKE_WB_MODE: "nodevice" },
      { restartDelayMs: 20, maxRestartDelayMs: 500, log: (m: string) => logs.push(m) },
    );
    await engine.start(cfg([VHF_A]));
    const delays = () => logs
      .map((m) => /respawn in (\d+)ms/.exec(m))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]));
    await waitFor(() => delays().length >= 4, 3000);
    await engine.stop();
    const d = delays();
    expect(d.length).toBeGreaterThanOrEqual(4);
    // Strictly increasing until the cap — 20, 40, 80, 160...
    expect(d[1]).toBeGreaterThan(d[0]!);
    expect(d[2]).toBeGreaterThan(d[1]!);
    expect(d[3]).toBeGreaterThan(d[2]!);
  });

  it("caps the backoff so a long-absent device still gets retried", async () => {
    // Backoff must not grow unbounded: an SDR the operator replugs an hour
    // later has to be picked up without a manual service restart.
    const logs: string[] = [];
    const { engine } = makeEngine(
      { FAKE_WB_MODE: "nodevice" },
      { restartDelayMs: 20, maxRestartDelayMs: 60, log: (m: string) => logs.push(m) },
    );
    await engine.start(cfg([VHF_A]));
    const delays = () => logs
      .map((m) => /respawn in (\d+)ms/.exec(m))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]));
    await waitFor(() => delays().length >= 5, 3000);
    await engine.stop();
    expect(Math.max(...delays())).toBeLessThanOrEqual(60);
  });

  it("a crash during warm-up cancels the settle timer — no stale warmup:ready", async () => {
    // The helper says 'ready' (arming the 1.5s warm-up settle timer) then dies
    // 100ms later. The timer must be cancelled on teardown, or it fires a false
    // 'ready' while no helper is live — clearing the kiosk overlay early and
    // marking the box warmed mid-restart.
    const { engine, events } = makeEngine(
      { FAKE_WB_MODE: "crash" },
      { autoRestart: false },
    );
    await engine.start(cfg([VHF_A]));
    await waitFor(() => events.some((e) => e.type === "error"), 2000);
    // Wait past the 1.5s settle: a leaked timer would have fired by now.
    await new Promise((r) => setTimeout(r, 1700));
    await engine.stop();
    const warmups = events.filter((e) => e.type === "warmup");
    // The timer was armed (the first tune emitted warmup:tuned)...
    expect(warmups.some((e) => e.type === "warmup" && e.phase === "tuned")).toBe(true);
    // ...but the crash cancelled it, so 'ready' must never have fired.
    expect(warmups.some((e) => e.type === "warmup" && e.phase === "ready")).toBe(false);
  });

  it("stop() leaves no helper process behind", async () => {
    const pids = tmpFile("pids");
    const { engine } = makeEngine({ FAKE_WB_PID_FILE: pids });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => lines(pids).length >= 1, 1000);
    await engine.stop();
    const dead = await waitFor(
      () => lines(pids).every((pid) => {
        try { process.kill(Number(pid), 0); return false; } catch { return true; }
      }),
      1000,
    );
    expect(dead).toBe(true);
  });

  describe("helper args + liveness watchdogs", () => {
    it("forwards nativeQuietDb as --quiet-db; sends no retired lane-plan/detect args", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
      await engine.start(cfg([VHF_A, VHF_B], { nativeQuietDb: -7.5 }));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      const a = lines(args)[0] ?? "";
      expect(a).toContain("--quiet-db -7.5");
      expect(a).not.toContain("--detect-via");
      expect(a).not.toContain("--lane-modes");
    });

    it("always passes --rate and --lanes: defaults 2.5 Msps / 32, config knobs, option overrides", async () => {
      const spawnArgs = async (c: ScanConfig, over: Record<string, unknown> = {}) => {
        const args = tmpFile("args");
        const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args }, over);
        await engine.start(c);
        await waitFor(() => lines(args).length >= 1, 1000);
        await engine.stop();
        return lines(args)[0] ?? "";
      };
      const d = await spawnArgs(cfg([VHF_A]));
      expect(d).toContain("--rate 2500000");
      expect(d).toContain("--lanes 32");
      const k = await spawnArgs(cfg([VHF_A], { lanesPerGroup: 32, sampleRateHz: 2_000_000 }));
      expect(k).toContain("--rate 2000000");
      expect(k).toContain("--lanes 32");
      // The weather radio pins its own rate + lanes regardless of the scan knobs.
      const wx = await spawnArgs(cfg([VHF_A], { lanesPerGroup: 32, sampleRateHz: 2_000_000 }),
        { sampleRateHz: 250_000, lanes: 2 });
      expect(wx).toContain("--rate 250000");
      expect(wx).toContain("--lanes 2");
      expect(wx).not.toContain("--rate 2000000");
    });

    it("groups at lanesPerGroup: 30 channels in 1 MHz = 1 group at the default 32 lanes, 3 groups at 12", async () => {
      const thirty = Array.from({ length: 30 }, (_, i) => ch(146_000_000 + i * 30_000));
      const groupsSeen = async (lanesPerGroup?: number) => {
        const tunes = tmpFile("tunes");
        const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes }, { groupDwellMs: 40 });
        await engine.start(cfg(thirty, lanesPerGroup === undefined ? {} : { lanesPerGroup }));
        await waitFor(() => lines(tunes).length >= 6, 2000);
        await engine.stop();
        const ts = lines(tunes).map((l) => JSON.parse(l) as { centerHz: number; channels: unknown[] });
        return { centers: new Set(ts.map((t) => t.centerHz)).size, sizes: ts.map((t) => t.channels.length) };
      };
      const wide = await groupsSeen();
      expect(wide.centers).toBe(1);
      expect(wide.sizes[0]).toBe(30);
      const narrow = await groupsSeen(12);
      expect(narrow.centers).toBe(3);
      expect(Math.max(...narrow.sizes)).toBe(12);
    });

    it("forwards nativeSsbGainDb as --ssb-gain-db; omits it when unset", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
      await engine.start(cfg([VHF_A], { nativeSsbGainDb: -6 }));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      expect(lines(args)[0] ?? "").toContain("--ssb-gain-db -6");
      const plainArgs = tmpFile("args");
      const plain = makeEngine({ FAKE_WB_ARGS_FILE: plainArgs });
      await plain.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(plainArgs).length >= 1, 1000);
      await plain.engine.stop();
      expect(lines(plainArgs)[0] ?? "").not.toContain("--ssb-gain-db");
    });

    it("passes fftwWisdomPath as --fftw-wisdom; omits it when unset", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args }, { fftwWisdomPath: "/var/lib/kerchunk-kiosk/fftw-wisdom" });
      await engine.start(cfg([VHF_A]));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      expect(lines(args)[0] ?? "").toContain("--fftw-wisdom /var/lib/kerchunk-kiosk/fftw-wisdom");
      const plainArgs = tmpFile("args");
      const plain = makeEngine({ FAKE_WB_ARGS_FILE: plainArgs });
      await plain.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(plainArgs).length >= 1, 1000);
      await plain.engine.stop();
      expect(lines(plainArgs)[0] ?? "").not.toContain("--fftw-wisdom");
    });

    it("passes the radio's ppm as --ppm; omits it when 0 or unset", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args }, { ppm: -12 });
      await engine.start(cfg([VHF_A]));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      expect(lines(args)[0] ?? "").toContain("--ppm -12");
      const zeroArgs = tmpFile("args");
      const zero = makeEngine({ FAKE_WB_ARGS_FILE: zeroArgs }, { ppm: 0 });
      await zero.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(zeroArgs).length >= 1, 1000);
      await zero.engine.stop();
      expect(lines(zeroArgs)[0] ?? "").not.toContain("--ppm");
    });

    it("forwards nativeAmGainDb as --am-gain-db; omits it when unset", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
      await engine.start(cfg([VHF_A], { nativeAmGainDb: -6 }));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      expect(lines(args)[0] ?? "").toContain("--am-gain-db -6");
      const plainArgs = tmpFile("args");
      const plain = makeEngine({ FAKE_WB_ARGS_FILE: plainArgs });
      await plain.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(plainArgs).length >= 1, 1000);
      await plain.engine.stop();
      expect(lines(plainArgs)[0] ?? "").not.toContain("--am-gain-db");
    });

    it("forwards fmAudioHpfHz as --audio-hpf-hz (including 0 = off); omits it when unset", async () => {
      for (const v of [0, 250]) {
        const args = tmpFile("args");
        const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
        await engine.start(cfg([VHF_A], { fmAudioHpfHz: v }));
        await waitFor(() => lines(args).length >= 1, 1000);
        await engine.stop();
        expect(lines(args)[0] ?? "").toContain(`--audio-hpf-hz ${v}`);
      }
      const plainArgs = tmpFile("args");
      const plain = makeEngine({ FAKE_WB_ARGS_FILE: plainArgs });
      await plain.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(plainArgs).length >= 1, 1000);
      await plain.engine.stop();
      expect(lines(plainArgs)[0] ?? "").not.toContain("--audio-hpf-hz");
    });

    it("gives only a SpyServer helper the AM low-pass", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
      await engine.start(cfg([VHF_A], { spyserver: { host: "airspy.local", port: 5555, audioBufferMs: 500, amAudioLpfHz: 4500 } }));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      expect(lines(args)[0] ?? "").toContain("--am-audio-lpf-hz 4500");
      const plainArgs = tmpFile("args");
      const plain = makeEngine({ FAKE_WB_ARGS_FILE: plainArgs });
      await plain.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(plainArgs).length >= 1, 1000);
      await plain.engine.stop();
      expect(lines(plainArgs)[0] ?? "").not.toContain("--am-audio-lpf-hz");
    });

    it("forwards fmAudioLpfHz as --audio-lpf-hz; omits it when unset", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
      await engine.start(cfg([VHF_A], { fmAudioLpfHz: 3500 }));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      expect(lines(args)[0] ?? "").toContain("--audio-lpf-hz 3500");
      const plainArgs = tmpFile("args");
      const plain = makeEngine({ FAKE_WB_ARGS_FILE: plainArgs });
      await plain.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(plainArgs).length >= 1, 1000);
      await plain.engine.stop();
      expect(lines(plainArgs)[0] ?? "").not.toContain("--audio-lpf-hz");
    });

    it("forwards speaker AGC/limiter knobs as flags; omits unset ones", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
      await engine.start(cfg([VHF_A], { speakerAgc: {
        agcTargetDb: -20, agcMaxGainDb: 12, agcMinGainDb: -10, agcAttackMs: 5,
        agcReleaseMs: 800, agcHoldBelowDb: -60, limiterCeiling: 0.6, limiterReleaseMs: 80,
      } }));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      const a = lines(args)[0] ?? "";
      for (const f of ["--agc-target-db -20", "--agc-max-gain-db 12", "--agc-min-gain-db -10",
        "--agc-attack-ms 5", "--agc-release-ms 800", "--agc-hold-below-db -60",
        "--limiter-ceiling 0.6", "--limiter-release-ms 80"]) expect(a).toContain(f);
      const partArgs = tmpFile("args");
      const part = makeEngine({ FAKE_WB_ARGS_FILE: partArgs });
      await part.engine.start(cfg([VHF_A], { speakerAgc: { agcReleaseMs: 600 } }));
      await waitFor(() => lines(partArgs).length >= 1, 1000);
      await part.engine.stop();
      const p = lines(partArgs)[0] ?? "";
      expect(p).toContain("--agc-release-ms 600");
      expect(p).not.toContain("--agc-target-db");
      expect(p).not.toContain("--limiter-ceiling");
      // The weather helper's config never carries speakerAgc: no AGC flags at all.
      const wxArgs = tmpFile("args");
      const wx = makeEngine({ FAKE_WB_ARGS_FILE: wxArgs });
      await wx.engine.start(cfg([VHF_A]));
      await waitFor(() => lines(wxArgs).length >= 1, 1000);
      await wx.engine.stop();
      expect(lines(wxArgs)[0] ?? "").not.toMatch(/--agc-|--limiter-/);
    });

    it("omits --quiet-db entirely when nativeQuietDb is unset (helper default applies)", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
      await engine.start(cfg([VHF_A]));
      await waitFor(() => lines(args).length >= 1, 1000);
      await engine.stop();
      expect(lines(args)[0] ?? "").not.toContain("--quiet-db");
    });

    it("retune never respawns for a topology change (lane slots fit every group)", async () => {
      const args = tmpFile("args");
      const tunes = tmpFile("tunes");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes }, { groupDwellMs: 60_000 });
      await engine.start(cfg([VHF_A]));
      await waitFor(() => lines(tunes).length >= 1, 1000);
      // More channels + an AM lane: the spawned lane slots just re-point.
      const many = Array.from({ length: 10 }, (_, i) => ch(146_000_000 + i * 25_000, i === 3 ? { mode: "am" } : {}));
      await engine.retune(cfg(many));
      await waitFor(() => lines(tunes).length >= 2, 1000);
      await engine.stop();
      expect(lines(args)).toHaveLength(1);
      expect(lines(tunes).length).toBeGreaterThanOrEqual(2);
    });

    it("journals the reason for a FIRST (soft-path) unexpected exit", async () => {
      const logs: string[] = [];
      const { engine } = makeEngine({ FAKE_WB_MODE: "noready" }, { readyTimeoutMs: 150, log: (m: string) => logs.push(m) });
      await engine.start(cfg([VHF_A]));
      await waitFor(() => logs.some((l) => l.startsWith("[wideband]") && l.includes('no "ready" within')), 2000);
      await engine.stop();
      expect(logs.some((l) => l.startsWith("[wideband]") && l.includes('no "ready" within'))).toBe(true);
    });

    it("respawns when the helper never says ready (ready watchdog)", async () => {
      const args = tmpFile("args");
      const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_MODE: "noready" }, { readyTimeoutMs: 200 });
      await engine.start(cfg([VHF_A]));
      const respawned = await waitFor(() => lines(args).length >= 2, 3000);
      await engine.stop();
      expect(respawned).toBe(true);
    });

    it("keeps the helper's real stderr on a ready-watchdog trip (NO_DEVICE diagnosis survives)", async () => {
      // Regression: watchdogFire used to overwrite lastStderrLine with its own
      // synthetic "no ready within..." reason, losing the helper's real stderr
      // (e.g. "failed to open RTL-SDR...") -- the operator's only diagnostic,
      // and also what the NO_DEVICE classifier regex matches against.
      const args = tmpFile("args");
      const { engine, events } = makeEngine(
        {
          FAKE_WB_ARGS_FILE: args,
          FAKE_WB_MODE: "noready",
          FAKE_WB_STDERR: "RuntimeError: failed to open RTL-SDR (serial KIOSK01): busy",
        },
        { readyTimeoutMs: 100, restartDelayMs: 50 },
      );
      await engine.start(cfg([VHF_A]));
      // Escalation (handleUnexpectedExit): failure #1 is a soft status:starting;
      // only a SECOND consecutive failure (still wedged before ready) emits the
      // hard "error" event that carries the reason text.
      await waitFor(() => lines(args).length >= 2, 3000);
      const gotError = await waitFor(
        () => events.some((e) => e.type === "error" && e.code === "NO_DEVICE"),
        3000,
      );
      await engine.stop();
      expect(gotError).toBe(true);
      const err = events.find((e) => e.type === "error" && e.code === "NO_DEVICE");
      const message = err && err.type === "error" ? err.message : "";
      expect(message).toContain('no "ready" within');
      expect(message).toContain("failed to open");
    });

    it("respawns when the helper goes silent after ready (silence watchdog); reason names the silence", async () => {
      const args = tmpFile("args");
      const { engine, events } = makeEngine(
        { FAKE_WB_ARGS_FILE: args, FAKE_WB_MODE: "silent" },
        { silenceTimeoutMs: 200, restartDelayMs: 50 },
      );
      await engine.start(cfg([VHF_A]));
      const respawned = await waitFor(() => lines(args).length >= 2, 3000);
      // Escalation: the first silence trip is a soft respawn; only the SECOND
      // consecutive one (still silent after respawn) emits the hard error
      // that carries the reason text.
      await waitFor(() => lines(args).length >= 3, 5000);
      const gotError = await waitFor(
        () => events.some((e) => e.type === "error" && e.message.includes("helper silent for")),
        3000,
      );
      await engine.stop();
      expect(respawned).toBe(true);
      expect(gotError).toBe(true);
    });

    it("a helper that only emits log lines still trips the silence watchdog (log doesn't count as liveness)", async () => {
      const args = tmpFile("args");
      // Never says anything but "log" after ready — a wedged DSP thread that
      // can still write heartbeat log lines. Spaced well inside
      // silenceTimeoutMs so a naive "any line re-arms" implementation would
      // never trip, but the total run outlasts silenceTimeoutMs so the
      // watchdog must still fire on genuine non-log silence.
      const script = [
        `{"ev":"log","msg":"heartbeat"}`,
        "sleep:60",
        `{"ev":"log","msg":"heartbeat"}`,
        "sleep:60",
        `{"ev":"log","msg":"heartbeat"}`,
        "sleep:60",
        `{"ev":"log","msg":"heartbeat"}`,
      ].join("\n");
      const { engine, events } = makeEngine(
        { FAKE_WB_ARGS_FILE: args, FAKE_WB_SCRIPT: script },
        { silenceTimeoutMs: 150, restartDelayMs: 50 },
      );
      await engine.start(cfg([VHF_A]));
      const respawned = await waitFor(() => lines(args).length >= 2, 3000);
      // Escalation (as in the plain-silence test above): the first trip is a
      // soft respawn, only the second consecutive one emits the hard error.
      await waitFor(() => lines(args).length >= 3, 5000);
      const gotError = await waitFor(
        () => events.some((e) => e.type === "error" && e.message.includes("helper silent for")),
        3000,
      );
      await engine.stop();
      expect(respawned).toBe(true);
      expect(gotError).toBe(true);
    });

  });

  it("forwards helper log events, rate-limited", async () => {
    const logs: string[] = [];
    const script = Array.from({ length: 15 }, (_, i) => `{"ev":"log","msg":"m${i}"}`).join("\n");
    const { engine } = makeEngine({ FAKE_WB_SCRIPT: script }, { log: (m: string) => logs.push(m), groupDwellMs: 60_000 });
    await engine.start(cfg([VHF_A]));
    await waitFor(() => logs.filter((l) => l.startsWith("[helper] m")).length >= 10, 2000);
    await new Promise((r) => setTimeout(r, 200));
    await engine.stop();
    const helperLines = logs.filter((l) => l.startsWith("[helper] m"));
    expect(helperLines).toHaveLength(10);                 // burst cap
    expect(helperLines[0]).toBe("[helper] m0");
  });

  it("flushes a pending log-suppression summary on stop (killChild), not just on the next window", async () => {
    const logs: string[] = [];
    const script = Array.from({ length: 15 }, (_, i) => `{"ev":"log","msg":"m${i}"}`).join("\n");
    const { engine } = makeEngine({ FAKE_WB_SCRIPT: script }, { log: (m: string) => logs.push(m), groupDwellMs: 60_000 });
    await engine.start(cfg([VHF_A]));
    await waitFor(() => logs.filter((l) => l.startsWith("[helper] m")).length >= 10, 2000);
    await engine.stop();
    expect(logs).toContain("[helper] 5 more log lines suppressed");
  });
});

describe("audible passthrough", () => {
  it("helper audible events surface as audible EngineEvents with the full channel", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: [
        `{"ev":"open","id":"${VHF_A.id}","db":-12}`,
        `{"ev":"audible","id":"${VHF_A.id}"}`,
        "sleep:100",
        `{"ev":"audible","id":null}`,
      ].join("\n"),
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => events.filter((e) => e.type === "audible").length >= 2, 1500);
    await engine.stop();
    const audibles = events.filter((e) => e.type === "audible") as Array<{ type: "audible"; channel: unknown }>;
    expect((audibles[0]!.channel as { id: string }).id).toBe(VHF_A.id);
    expect(audibles[1]!.channel).toBeNull();
  });
});

describe("mode passthrough", () => {
  it("tune carries each channel's demod mode (AM airband vs NFM)", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([{ ...VHF_A, mode: "am" }, VHF_B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    expect(first.channels.map((c: { mode: string }) => c.mode)).toEqual(["am", "nfm"]);
  });
});

describe("priority passthrough", () => {
  it("tune carries each channel's priority flag", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([{ ...VHF_A, priority: true }, VHF_B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    expect(first.channels.map((c: { priority: boolean }) => c.priority)).toEqual([true, false]);
  });
});

describe("monitor mode passthrough", () => {
  it("tune carries monitor: true so the helper holds the channel open unsquelched", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start({ ...cfg([VHF_A]), monitor: true });
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    expect(JSON.parse(lines(tunes)[0]!).monitor).toBe(true);
  });
});

describe("overlapping teardown (bank-toggle race)", () => {
  it("a helper that ignores quit is SIGKILLed even when a second teardown overlaps", async () => {
    // Operator-replicated: all banks off -> new bank on (rapid stop/start
    // cycles). The old per-class kill timer could be CANCELLED by the next
    // teardown, leaving a wedged helper holding the device forever.
    const pids = tmpFile("pids");
    const { engine } = makeEngine({ FAKE_WB_PID_FILE: pids, FAKE_WB_MODE: "wedge" });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => lines(pids).length >= 1, 1000);
    const pid = Number(lines(pids)[0]);
    await engine.stop();   // schedules the grace SIGKILL
    await engine.stop();   // second teardown — used to cancel that SIGKILL
    const dead = await waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, 2000);
    expect(dead).toBe(true);
  });
});

describe("close call", () => {
  it("helper closecall surfaces as a closecall EngineEvent", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"closecall","freqHz":462887500}`,
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => events.some((e) => e.type === "closecall"), 1000);
    await engine.stop();
    const cc = events.find((e) => e.type === "closecall");
    expect(cc && cc.type === "closecall" && cc.freqHz).toBe(462887500);
  });

  it("a cc lane opening yields an active event with a synthesized CLOSE CALL channel", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: [
        `{"ev":"closecall","freqHz":462887500}`,
        `{"ev":"open","id":"cc_462887500","db":-5}`,
        `{"ev":"audible","id":"cc_462887500"}`,
      ].join("\n"),
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => events.some((e) => e.type === "active"), 1000);
    await engine.stop();
    const active = events.find((e) => e.type === "active");
    expect(active && active.type === "active" && active.channel.alphaTag).toBe("CLOSE CALL");
    expect(active && active.type === "active" && active.freq).toBe(462887500);
    const audible = events.find((e) => e.type === "audible");
    expect(audible && audible.type === "audible" && audible.channel?.freq).toBe(462887500);
  });

  it("tune carries knownHz (all config channels) and the closeCall switch", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B, { ...UHF, enabled: false }], { closeCall: true, closeCallDb: 15 }));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    expect(first.closeCall).toBe(true);
    expect(first.closeCallDb).toBe(15);
    // knownHz includes DISABLED channels too — they must not re-trigger.
    expect(first.knownHz).toContain(UHF.freq);
    expect(first.knownHz).toContain(VHF_A.freq);
  });
});

describe("skip + lockout", () => {
  it("knownHz includes locked-out frequencies so they never re-trigger", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B], { lockoutHz: [462887500] }));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    expect(JSON.parse(lines(tunes)[0]!).knownHz).toContain(462887500);
  });

  it("skip() sends the skip command to the helper", async () => {
    const cmds = tmpFile("cmds");
    const { engine } = makeEngine({ FAKE_WB_CMDS_FILE: cmds });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => lines(cmds).some((l) => l.includes('"cmd":"tune"')), 1000);
    engine.skip();
    const got = await waitFor(() => lines(cmds).some((l) => l.includes('"cmd":"skip"')), 1000);
    await engine.stop();
    expect(got).toBe(true);
  });

  it("skip(holdoffSeconds) carries the holdoff — temp lockout is a long skip", async () => {
    const cmds = tmpFile("cmds");
    const { engine } = makeEngine({ FAKE_WB_CMDS_FILE: cmds });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => lines(cmds).some((l) => l.includes('"cmd":"tune"')), 1000);
    engine.skip(1800);
    const got = await waitFor(() => lines(cmds).some((l) =>
      l.includes('"cmd":"skip"') && l.includes('"holdoffS":1800')), 1000);
    await engine.stop();
    expect(got).toBe(true);
  });
});

describe("per-channel leveler retired", () => {
  it("tune sends no levelDb, even for a config still carrying levelTrimDb", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([{ ...VHF_A, levelTrimDb: -8.5 } as typeof VHF_A, VHF_B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    for (const c of first.channels) expect(c).not.toHaveProperty("levelDb");
  });

  it("a stray helper level event is ignored (not surfaced)", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"level","id":"${VHF_A.id}","db":-6.3}`,
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await new Promise((r) => setTimeout(r, 200));
    await engine.stop();
    expect(events.some((e) => (e as { type: string }).type === "level")).toBe(false);
  });
});

describe("hear-vs-see passthrough", () => {
  it("tune carries each channel's audible flag", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([{ ...VHF_A, audible: false }, VHF_B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    expect(first.channels.map((c: { audible: boolean }) => c.audible)).toEqual([false, true]);
  });
});

describe("CTCSS tone squelch passthrough", () => {
  it("tune carries ctcssHz only on toned channels", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([{ ...VHF_A, ctcssHz: 100.0 }, VHF_B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    expect(first.channels[0].ctcssHz).toBe(100.0);
    expect(first.channels[1]).not.toHaveProperty("ctcssHz");
  });

  it("helper tone => tone EngineEvent", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"tone","id":"${VHF_A.id}","ctcssHz":151.4}`,
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => events.some((e) => e.type === "tone"), 1000);
    await engine.stop();
    const tone = events.find((e) => e.type === "tone");
    expect(tone && tone.type === "tone" && [tone.channelId, tone.ctcssHz]).toEqual([VHF_A.id, 151.4]);
  });
});

describe("DCS squelch passthrough", () => {
  it("tune carries dcs only on coded channels", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([{ ...VHF_A, dcsCode: "023N" }, VHF_B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    const first = JSON.parse(lines(tunes)[0]!);
    expect(first.channels[0].dcs).toBe("023N");
    expect(first.channels[0]).not.toHaveProperty("ctcssHz");
    expect(first.channels[1]).not.toHaveProperty("dcs");
  });

  it("helper tone with dcs => tone EngineEvent carrying dcs", async () => {
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"tone","id":"${VHF_A.id}","dcs":"047N"}`,
    });
    await engine.start(cfg([VHF_A, VHF_B]));
    await waitFor(() => events.some((e) => e.type === "tone"), 1000);
    await engine.stop();
    const tone = events.find((e) => e.type === "tone");
    expect(tone && tone.type === "tone" && [tone.channelId, tone.dcs, tone.ctcssHz]).toEqual([VHF_A.id, "047N", undefined]);
  });
});

describe("retune (re-point vs respawn)", () => {
  // Three channels within one 2 MHz window => a single 3-channel group.
  const A = ch(146_790_000);            // slot 0
  const B = ch(147_330_000);            // slot 1
  const C = ch(147_900_000);            // slot 2 (SAME lane)

  it("re-points (no respawn) for a same-shape edit (rename)", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([A, B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    const tunesBefore = lines(tunes).length;
    await engine.retune(cfg([{ ...A, alphaTag: "renamed" }, B])); // same shape
    await waitFor(() => lines(tunes).length > tunesBefore, 1000);
    await engine.stop();
    expect(lines(args)).toHaveLength(1);                   // ONE helper, never respawned
  });

  it("re-points for a SMALLER config (the weather break-in: one NFM channel)", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([A, B, C]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.retune(cfg([ch(162_550_000)]));
    await waitFor(() => lines(tunes).length >= 2, 1000);
    await engine.stop();
    expect(lines(args)).toHaveLength(1);
  });

  it("re-points (no respawn) when an added channel grows the group — slots fit every group", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([A, B]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.retune(cfg([A, B, C]));                   // one group of 3
    await waitFor(() => lines(tunes).length >= 2, 1000);
    await engine.stop();
    expect(lines(args)).toHaveLength(1);
    const last = JSON.parse(lines(tunes).at(-1) ?? "{}") as { channels?: unknown[] };
    expect(last.channels).toHaveLength(3);                 // the new channel rides the re-point
  });

  it("re-points (no respawn) when an edit switches a channel to AM", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([A, B, C]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.retune(cfg([A, { ...B, mode: "am" }, C]));
    await waitFor(() => lines(tunes).length >= 2, 1000);
    await engine.stop();
    expect(lines(args)).toHaveLength(1);
    expect(lines(tunes).at(-1)).toContain('"mode":"am"');
  });

  it("respawns when lanesPerGroup or sampleRateHz changes (spawn-time args); re-points when unchanged", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes }, { groupDwellMs: 60_000 });
    await engine.start(cfg([A, B], { lanesPerGroup: 16 }));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.retune(cfg([A, B, C], { lanesPerGroup: 16 }));    // same shape: re-point
    await waitFor(() => lines(tunes).length >= 2, 1000);
    expect(lines(args)).toHaveLength(1);
    await engine.retune(cfg([A, B, C], { lanesPerGroup: 24 }));
    await waitFor(() => lines(args).length >= 2, 1000);
    expect(lines(args)).toHaveLength(2);
    expect(lines(args)[1]).toContain("--lanes 24");
    await engine.retune(cfg([A, B, C], { lanesPerGroup: 24, sampleRateHz: 2_200_000 }));
    await waitFor(() => lines(args).length >= 3, 1000);
    await engine.stop();
    expect(lines(args)).toHaveLength(3);
    expect(lines(args)[2]).toContain("--rate 2200000");
  });

  it("tears the helper down (releases the SDR) when the last channel is deleted", async () => {
    const args = tmpFile("args");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
    await engine.start(cfg([A]));                          // 1 helper
    await waitFor(() => lines(args).length >= 1, 1000);
    await engine.retune(cfg([]));                          // empty: must NOT re-point onto nothing
    // No new helper spawned for the empty set (start() with zero groups runs
    // with no helper at all — see start()'s early return)...
    expect(lines(args).length).toBe(1);
    // ...and the prior helper was released: a later real config must SPAWN
    // afresh (if it were still alive, retune would have re-pointed it instead).
    await engine.retune(cfg([A]));
    await waitFor(() => lines(args).length >= 2, 2000);
    await engine.stop();
    expect(lines(args).length).toBe(2);
  });
});

describe("PCM tee gating", () => {
  it("builds the PCM tee when only close call recording is on", async () => {
    const args = tmpFile("args");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
    await engine.start(cfg([VHF_A], { recordCloseCalls: true }));
    await waitFor(() => lines(args).length >= 1, 1000);
    await engine.stop();
    expect(lines(args)[0]).toContain("--audio-fd");
  });

  it("does not build the PCM tee when recording is off", async () => {
    const args = tmpFile("args");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
    await engine.start(cfg([VHF_A]));
    await waitFor(() => lines(args).length >= 1, 1000);
    await engine.stop();
    expect(lines(args)[0]).not.toContain("--audio-fd");
  });
});

describe("activity-weighted dwell (scan.autoDwell)", () => {
  // Three groups: a VHF pair (group 0), 155 MHz (group 1), UHF (group 2).
  const MID = ch(155_475_000);
  const three = [VHF_A, VHF_B, MID, UHF];
  // Frozen, hand-advanced clock: the (real) hop timer only hops when WE move
  // time, so the plan is observable without racing it.
  function clockEngine(env: Record<string, string>, over: Record<string, unknown> = {}) {
    const clock = { t: 1_000_000 };
    const made = makeEngine(env, { groupDwellMs: 3000, now: () => clock.t, ...over });
    return { ...made, clock };
  }
  const opens = (id: string, n: number) => Array.from({ length: n }, () =>
    [`{"ev":"open","id":"${id}","db":-10}`, `{"ev":"close","id":"${id}"}`]).flat().join("\n");
  const closes = (events: EngineEvent[]) => events.filter((e) => e.type === "release").length;

  it("cold start: every group gets the same (base) dwell", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = clockEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg(three));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    expect(engine.groupDwellPlan()).toEqual([3000, 3000, 3000]);
    await engine.stop();
  });

  it("a group with opens dwells longer, idle groups shorter — bounded by min/max", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events } = clockEngine({
      FAKE_WB_TUNES_FILE: tunes, FAKE_WB_SCRIPT: opens(VHF_A.id, 3),
    });
    await engine.start(cfg(three));
    expect(await waitFor(() => closes(events) >= 3, 1000)).toBe(true);
    // a = [3,0,0], mean 1: (3+1)/2 = 2.0 (max), (0+1)/2 = 0.5 (min).
    expect(engine.groupDwellPlan()).toEqual([6000, 1500, 1500]);
    // Tighter bounds apply live, with no tune and no respawn.
    const tunesBefore = lines(tunes).length;
    engine.updateScheduling({ autoDwell: { maxFactor: 1.5, minFactor: 0.8 } });
    expect(engine.groupDwellPlan()).toEqual([4500, 2400, 2400]);
    expect(lines(tunes)).toHaveLength(tunesBefore);
    await engine.stop();
  });

  it("an idle group never shrinks below 1 s", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events } = clockEngine(
      { FAKE_WB_TUNES_FILE: tunes, FAKE_WB_SCRIPT: opens(VHF_A.id, 3) },
      { groupDwellMs: 1500 },
    );
    await engine.start(cfg(three, { autoDwell: { minFactor: 0.2 } }));
    expect(await waitFor(() => closes(events) >= 3, 1000)).toBe(true);
    expect(engine.groupDwellPlan()).toEqual([3000, 1000, 1000]);
    await engine.stop();
  });

  it("activity decays with the half-life", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events, clock } = clockEngine({
      FAKE_WB_TUNES_FILE: tunes, FAKE_WB_SCRIPT: opens(VHF_A.id, 3),
    }, { groupDwellMs: 60_000 }); // no hop while the clock jumps
    await engine.start(cfg(three, { autoDwell: { halfLifeMin: 1, maxFactor: 5, minFactor: 0.2 } }));
    expect(await waitFor(() => closes(events) >= 3, 1000)).toBe(true);
    // t0: a0 = 3, mean 1 -> 4/2 = 2.0; idle 1/2 = 0.5.
    expect(engine.groupDwellPlan()[0]).toBeCloseTo(120_000);
    // One half-life later: a0 = 1.5, mean 0.5 -> 2.5/1.5; idle 1/1.5.
    clock.t += 60_000;
    const [g0, g1] = engine.groupDwellPlan();
    expect(g0).toBeCloseTo(60_000 * 2.5 / 1.5);
    expect(g1).toBeCloseTo(60_000 / 1.5);
    await engine.stop();
  });

  it("the hop timer honors the scaled dwell", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events, clock } = clockEngine({
      FAKE_WB_TUNES_FILE: tunes, FAKE_WB_SCRIPT: opens(VHF_A.id, 3),
    });
    await engine.start(cfg(three));
    expect(await waitFor(() => closes(events) >= 3, 1000)).toBe(true);
    const start = lines(tunes).length;
    clock.t += 4000; // past the 3 s base, inside the busy group's 6 s
    await new Promise((r) => setTimeout(r, 300));
    expect(lines(tunes)).toHaveLength(start);
    clock.t += 2100;
    expect(await waitFor(() => lines(tunes).length > start, 1000)).toBe(true);
    await engine.stop();
  });

  it("enabled:false keeps the plain (old) dwell whatever the traffic", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events } = clockEngine({
      FAKE_WB_TUNES_FILE: tunes, FAKE_WB_SCRIPT: opens(VHF_A.id, 3),
    });
    await engine.start(cfg(three, { autoDwell: { enabled: false } }));
    expect(await waitFor(() => closes(events) >= 3, 1000)).toBe(true);
    expect(engine.groupDwellPlan()).toEqual([3000, 3000, 3000]);
    await engine.stop();
  });

  it("bank dwellWeight stays the base the activity factor scales", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = clockEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B, { ...MID, dwellWeight: 2 } as Channel, UHF]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    expect(engine.groupDwellPlan()).toEqual([3000, 6000, 3000]);
    await engine.stop();
  });

  it("opens on muted or Close Call lanes don't count as the group's traffic", async () => {
    const tunes = tmpFile("tunes");
    const muted = { ...VHF_A, audible: false };
    const { engine, events } = clockEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: [opens(muted.id, 2), opens("cc_146900000", 2)].join("\n"),
    });
    await engine.start(cfg([muted, VHF_B, MID, UHF]));
    expect(await waitFor(() => closes(events) >= 4, 1000)).toBe(true);
    expect(engine.groupDwellPlan()).toEqual([3000, 3000, 3000]);
    await engine.stop();
  });

});

describe("priority revisit (scan.priorityRevisit)", () => {
  // Groups: 0 = VHF pair, 1 = MID (155 MHz), 2 = UHF. Hand-advanced clock; the
  // real 100 ms tick picks up each jump. Long base dwell so only revisits hop.
  const MID = ch(155_475_000);
  function clockEngine(env: Record<string, string>, over: Record<string, unknown> = {}) {
    const clock = { t: 1_000_000 };
    const made = makeEngine(env, { groupDwellMs: 10_000, now: () => clock.t, ...over });
    return { ...made, clock };
  }
  const tuneIds = (file: string): string[][] => lines(file).map((l) =>
    ((JSON.parse(l) as { channels: Array<{ id: string }> }).channels).map((c) => c.id));
  const G0 = [VHF_A.id, VHF_B.id];
  const G1 = [MID.id];
  const G2 = [UHF.id];
  const settle = () => new Promise((r) => setTimeout(r, 300));
  // These cases are timed around a 4 s peek interval (the shipped default is 8 s).
  const noAuto = { autoDwell: { enabled: false }, priorityRevisit: { everyMs: 4000 } };

  it("peeks at the priority group every everyMs, then returns and resumes the remaining dwell", async () => {
    const tunes = tmpFile("tunes");
    const { engine, clock } = clockEngine({ FAKE_WB_TUNES_FILE: tunes }, { groupDwellMs: 5000 });
    await engine.start(cfg([VHF_A, VHF_B, MID, { ...UHF, priority: true }], noAuto));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    clock.t += 3900;
    await settle();
    expect(tuneIds(tunes)).toEqual([G0]);            // not yet due
    clock.t += 200;                                  // 4.1 s of quiet G0 dwell
    expect(await waitFor(() => lines(tunes).length >= 2, 1000)).toBe(true);
    expect(tuneIds(tunes)[1]).toEqual(G2);           // the priority peek
    clock.t += 700;                                  // lookMs
    expect(await waitFor(() => lines(tunes).length >= 3, 1000)).toBe(true);
    expect(tuneIds(tunes)[2]).toEqual(G0);           // back to the interrupted group
    // 4.1 s of its 5 s were spent: it resumes with ~0.9 s left, not a fresh 5 s.
    clock.t += 1000;
    expect(await waitFor(() => lines(tunes).length >= 4, 1000)).toBe(true);
    expect(tuneIds(tunes)[3]).toEqual(G1);
    await engine.stop();
  });

  it("an open during the look holds on the priority group, and doesn't count as its activity", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events, clock } = clockEngine({
      FAKE_WB_TUNES_FILE: tunes,
      // Emitted ~1 s after the first tune: the test has hopped to the peek by then.
      FAKE_WB_SCRIPT: ["sleep:1000", `{"ev":"open","id":"${UHF.id}","db":-10}`].join("\n"),
    });
    await engine.start(cfg([VHF_A, VHF_B, MID, { ...UHF, priority: true }], { priorityRevisit: { everyMs: 4000 } }));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    clock.t += 4100;
    expect(await waitFor(() => lines(tunes).length >= 2, 1000)).toBe(true);
    expect(tuneIds(tunes)[1]).toEqual(G2);
    expect(await waitFor(() => events.some((e) => e.type === "active"), 2000)).toBe(true);
    clock.t += 5000;                                 // far past lookMs
    await settle();
    expect(lines(tunes)).toHaveLength(2);            // held on the priority open
    expect(engine.groupDwellPlan()).toEqual([10_000, 10_000, 10_000]); // not credited
    await engine.stop();
  });

  it("never revisits while the current group holds an open", async () => {
    const tunes = tmpFile("tunes");
    const { engine, events, clock } = clockEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${VHF_A.id}","db":-10}`,
    });
    await engine.start(cfg([VHF_A, VHF_B, MID, { ...UHF, priority: true }], noAuto));
    expect(await waitFor(() => events.some((e) => e.type === "signal"), 1000)).toBe(true);
    clock.t += 8000;
    await settle();
    expect(lines(tunes)).toHaveLength(1);
    await engine.stop();
  });

  it("round-robins between priority channels in different groups", async () => {
    const tunes = tmpFile("tunes");
    const { engine, clock } = clockEngine({ FAKE_WB_TUNES_FILE: tunes }, { groupDwellMs: 60_000 });
    await engine.start(cfg([VHF_A, VHF_B, { ...MID, priority: true }, { ...UHF, priority: true }], noAuto));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    for (let n = 2; n <= 5; n++) {
      clock.t += n % 2 === 0 ? 4100 : 700;           // peek, return, peek, return
      expect(await waitFor(() => lines(tunes).length >= n, 1000)).toBe(true);
    }
    expect(tuneIds(tunes)).toEqual([G0, G1, G0, G2, G0]);
    await engine.stop();
  });

  it("no revisit when the priority channel's group is the current group", async () => {
    const tunes = tmpFile("tunes");
    const { engine, clock } = clockEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([{ ...VHF_A, priority: true }, VHF_B, MID, UHF], noAuto));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    clock.t += 8000;
    await settle();
    expect(lines(tunes)).toHaveLength(1);
    await engine.stop();
  });

  it("enabled:false never revisits", async () => {
    const tunes = tmpFile("tunes");
    const { engine, clock } = clockEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B, MID, { ...UHF, priority: true }],
      { ...noAuto, priorityRevisit: { enabled: false } }));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    clock.t += 8000;
    await settle();
    expect(lines(tunes)).toHaveLength(1);
    await engine.stop();
  });

  it("no revisit in monitor mode (weather break-in / direct tune)", async () => {
    const tunes = tmpFile("tunes");
    const { engine, clock } = clockEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A, VHF_B, MID, { ...UHF, priority: true }], { ...noAuto, monitor: true }));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    clock.t += 8000;
    await settle();
    expect(lines(tunes)).toHaveLength(1);
    await engine.stop();
  });

  it("a silent Close Call open does not hold the rotation; an audible one does", async () => {
    for (const [ranges, expectHop] of [[[[144_000_000, 148_000_000]], false], [[], true]] as const) {
      const tunes = tmpFile("tunes");
      const { engine, events } = makeEngine({
        FAKE_WB_TUNES_FILE: tunes,
        FAKE_WB_SCRIPT: `{"ev":"open","id":"cc_146012500","db":-10}`,
      }, { groupDwellMs: 1000 });
      await engine.start(cfg([VHF_A, VHF_B, UHF], { ccAudibleHz: ranges as Array<[number, number]> }));
      expect(await waitFor(() => events.some((e) => e.type === "active" && e.channel.id === "cc_146012500"), 1000)).toBe(true);
      const at = lines(tunes).length;
      const hopped = await waitFor(() => lines(tunes).length > at, 2500);
      await engine.stop();
      expect(hopped).toBe(expectHop);
    }
  });

  it("tune commands carry ccAudibleHz", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(cfg([VHF_A], { ccAudibleHz: [[1, 2]] }));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.stop();
    expect(JSON.parse(lines(tunes)[0]!).ccAudibleHz).toEqual([[1, 2]]);
  });

  it("a hop releases every still-open lane (the map's front settles)", async () => {
    const muted = ch(146_790_000, { audible: false });
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${muted.id}","db":-10}`,   // never closes
    }, { groupDwellMs: 300 });
    await engine.start(cfg([muted, VHF_B, UHF]));
    expect(await waitFor(() => events.some((e) => e.type === "release" && e.channelId === muted.id), 2500)).toBe(true);
    await engine.stop();
  });

  it("a silent close does not restart the dwell clock", async () => {
    const muted = ch(146_790_000, { audible: false });
    const tunes = tmpFile("tunes");
    // Opens and closes repeatedly: under the old rule each close re-armed
    // groupStartedAt and the window never hopped.
    const burst = Array.from({ length: 40 }, () =>
      `{"ev":"open","id":"${muted.id}","db":-10}\n{"ev":"close","id":"${muted.id}"}`).join("\n");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes, FAKE_WB_SCRIPT: burst, FAKE_WB_SCRIPT_GAP_MS: "50" },
      { groupDwellMs: 800 });
    await engine.start(cfg([muted, VHF_B, UHF]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    const at = lines(tunes).length;
    expect(await waitFor(() => lines(tunes).length > at, 2000)).toBe(true);
    await engine.stop();
  });


  it("a hop emits release then idle before that hop's tuned", async () => {
    const muted = ch(146_790_000, { audible: false });
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${muted.id}","db":-10}`,
    }, { groupDwellMs: 300 });
    await engine.start(cfg([muted, VHF_B, UHF]));
    expect(await waitFor(() => events.some((e) => e.type === "release"), 2500)).toBe(true);
    await waitFor(() => events.some((e) => e.type === "tuned" && events.findIndex((x) => x.type === "release") < events.indexOf(e)), 1000);
    const types = events.map((e) => e.type);
    const r = types.indexOf("release");
    expect(types[r + 1]).toBe("idle");
    expect(types.indexOf("tuned", r)).toBeGreaterThan(r + 1);
    await engine.stop();
  });

  it("a late helper close after a hop adds no release, idle or dwell re-arm", async () => {
    const muted = ch(146_790_000, { audible: false });
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${muted.id}","db":-10}\nsleep:700\n{"ev":"close","id":"${muted.id}"}`,
    }, { groupDwellMs: 300 });
    await engine.start(cfg([muted, VHF_B, UHF]));
    expect(await waitFor(() => events.some((e) => e.type === "release"), 2500)).toBe(true);
    await new Promise((r) => setTimeout(r, 1000)); // the late close lands meanwhile
    expect(events.filter((e) => e.type === "release" && e.channelId === muted.id).length).toBe(1);
    expect(events.filter((e) => e.type === "idle").length).toBe(1);
    await engine.stop();
  });

  it("an audible close still re-arms the dwell clock", async () => {
    const loud = ch(146_790_000, { audible: true });
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({
      FAKE_WB_TUNES_FILE: tunes,
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${loud.id}","db":-10}\nsleep:500\n{"ev":"close","id":"${loud.id}"}`,
    }, { groupDwellMs: 300 });
    await engine.start(cfg([loud, VHF_B, UHF]));
    await waitFor(() => lines(tunes).length >= 1, 1000);
    const at = lines(tunes).length;
    await new Promise((r) => setTimeout(r, 650)); // past the close (~500 ms)
    const t0 = Date.now();
    expect(await waitFor(() => lines(tunes).length > at, 2000)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThan(100);
    await engine.stop();
  });

  it("a max-hold force-hop releases the stuck lane", async () => {
    const stuck = ch(146_790_000, { audible: true });
    const { engine, events } = makeEngine({
      FAKE_WB_SCRIPT: `{"ev":"open","id":"${stuck.id}","db":-10}`,
    }, { groupDwellMs: 200, maxHoldMs: 400 });
    await engine.start(cfg([stuck, VHF_B, UHF]));
    expect(await waitFor(() => events.some((e) => e.type === "release" && e.channelId === stuck.id), 3000)).toBe(true);
    await engine.stop();
  });

});

describe("SpyServer source", () => {
  const SPY = { host: "airspy.local", port: 5555, digitalGain: 32, audioBufferMs: 500 };
  const CB = cbChannels(cbDefaultChannels(32));
  const spyCfg = (over: Partial<ScanConfig> = {}) =>
    cfg(CB, { spyserver: SPY, windowBandwidthHz: 600_000, flatBandwidthHz: 600_000, gain: 30, lanesPerGroup: 32, ...over });
  const rtlCfg = (over: Partial<ScanConfig> = {}) => cfg([VHF_A], { gain: 30, lanesPerGroup: 32, ...over });
  const isLoud = (e: EngineEvent) => e.type === "warmup" || (e.type === "status" && e.state === "stopped");

  it("helper args over SpyServer have no RTL selector, rate, gain or ppm", async () => {
    const args = tmpFile("args");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args }, { rtlSerial: "KIOSK01", ppm: 3 });
    await engine.start(spyCfg());
    await waitFor(() => lines(args).length >= 1, 1000);
    await engine.stop();
    const a = lines(args)[0] ?? "";
    expect(a).toContain("--spyserver airspy.local:5555");
    expect(a).toContain("--spyserver-digital-gain 32");
    expect(a).toContain("--audio-buffer-ms 500");
    expect(a).toContain("--lanes 32");
    expect(a).not.toContain("--rtl-");
    expect(a).not.toContain("--rate");
    expect(a).not.toContain("--gain 30");
    expect(a).not.toContain("--ppm");
    expect(a).not.toContain("--spyserver-gain");
  });

  it("helper args without SpyServer are unchanged", async () => {
    const args = tmpFile("args");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args }, { rtlSerial: "KIOSK01", ppm: 3 });
    await engine.start(rtlCfg());
    await waitFor(() => lines(args).length >= 1, 1000);
    await engine.stop();
    const a = lines(args)[0] ?? "";
    expect(a).toContain("--rtl-serial KIOSK01");
    expect(a).toContain("--rate 2500000");
    expect(a).toContain("--gain 30");
    expect(a).toContain("--ppm 3");
    expect(a).not.toContain("spyserver");
    expect(a).not.toContain("--audio-buffer-ms");
  });

  it("CB fits one window, centered in the empty 27.195 MHz slot so no channel sits on the spike", async () => {
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_TUNES_FILE: tunes });
    await engine.start(spyCfg());
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await new Promise((r) => setTimeout(r, 300));   // past several dwell periods: a second group would hop
    await engine.stop();
    const all = lines(tunes).map((l) => JSON.parse(l) as { centerHz: number; channels: { freqHz: number }[] });
    expect(new Set(all.map((t) => t.centerHz))).toEqual(new Set([27_195_000]));
    expect(all[0]!.channels).toHaveLength(32);
    for (const c of all[0]!.channels) {
      expect(Math.abs(c.freqHz - 27_195_000)).toBeGreaterThanOrEqual(10_000);
      expect(Math.abs(c.freqHz - 27_195_000)).toBeLessThanOrEqual(300_000);
    }
  });

  it("a retune across sources replaces the helper, with no warm-up and no stopped state", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine, events } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes });
    await engine.start(rtlCfg());
    expect(await waitFor(() => events.some((e) => e.type === "warmup" && e.phase === "ready"), 4000)).toBe(true);
    const mark = events.length;
    await engine.retune(spyCfg());
    expect(await waitFor(() => lines(args).length === 2 && lines(tunes).some((l) => l.includes("27195000")), 2000)).toBe(true);
    await engine.retune(rtlCfg());
    expect(await waitFor(() => lines(args).length === 3, 2000)).toBe(true);
    await new Promise((r) => setTimeout(r, 1700));   // past the warm-up settle: nothing may fire late
    expect(lines(args)[1]).toContain("--spyserver");
    expect(lines(args)[2]).not.toContain("--spyserver");
    expect(events.slice(mark).filter(isLoud)).toEqual([]);
    await engine.stop();
  });

  it("a retune across sources during the warm-up settle still finishes warming up", async () => {
    const { engine, events } = makeEngine({});
    await engine.start(rtlCfg());
    expect(await waitFor(() => events.some((e) => e.type === "warmup" && e.phase === "tuned"), 1000)).toBe(true);
    await engine.retune(spyCfg());
    expect(await waitFor(() => events.some((e) => e.type === "warmup" && e.phase === "ready"), 3500)).toBe(true);
    await engine.stop();
  });

  it("a same-source retune still re-points without a respawn", async () => {
    const args = tmpFile("args");
    const tunes = tmpFile("tunes");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_TUNES_FILE: tunes });
    await engine.start(spyCfg());
    await waitFor(() => lines(tunes).length >= 1, 1000);
    await engine.retune(spyCfg({ channels: cbChannels([19]) }));
    await waitFor(() => lines(tunes).some((l) => (JSON.parse(l) as { channels: unknown[] }).channels.length === 1), 1000);
    await engine.stop();
    expect(lines(args)).toHaveLength(1);
  });

  it("a retune across sources during restart backoff spawns now and cancels the timer", async () => {
    const args = tmpFile("args");
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const wrapper = join(dir, "helper.sh");
    // The new source must stay up: a failing helper's own exit would clear the old timer and hide a leak.
    writeFileSync(wrapper, `#!/bin/bash\ncase "$*" in *--spyserver*) echo "$*" >> "${args}"; exit 1;; esac\nexec "${FAKE}" "$@"\n`, { mode: 0o755 });
    const { engine, events } = makeEngine({ FAKE_WB_ARGS_FILE: args }, { helperCmd: [wrapper], restartDelayMs: 1000 });
    await engine.start(spyCfg());
    // start() itself reports "starting" once; the second one is the exit going into backoff.
    expect(await waitFor(() => events.filter((e) => e.type === "status" && e.state === "starting").length >= 2, 1000)).toBe(true);
    const mark = events.length;
    await engine.retune(rtlCfg());
    expect(await waitFor(() => lines(args).length === 2, 700)).toBe(true);
    expect(lines(args)[1]).not.toContain("--spyserver");
    await new Promise((r) => setTimeout(r, 1100));   // past the backoff, engine still running
    expect(lines(args)).toHaveLength(2);
    // It never got warm, so its first warm-up may finish. It must not restart.
    expect(events.slice(mark).filter((e) => (e.type === "warmup" && e.phase === "booting") || (e.type === "status" && e.state === "stopped"))).toEqual([]);
    await engine.stop();
  });

  it("quick source switches leave one child, on the last source", async () => {
    const args = tmpFile("args");
    const pids = tmpFile("pids");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_PID_FILE: pids });
    await engine.start(spyCfg());
    await waitFor(() => lines(args).length === 1, 1000);
    await engine.retune(rtlCfg());
    await engine.retune(spyCfg());
    await waitFor(() => lines(pids).length === 3, 1000);
    const living = () => lines(pids).filter((p) => { try { process.kill(Number(p), 0); return true; } catch { return false; } });
    expect(await waitFor(() => living().length === 1, 3000)).toBe(true);   // the old ones go within the kill grace
    // Children start close together, so the files' order isn't spawn order: ask the engine.
    expect(living()).toEqual([String(engine.helperPid)]);
    expect(lines(args).filter((l) => l.includes("--spyserver"))).toHaveLength(2);
    expect(engine.helperSource).toBe("airspy.local:5555");
    await engine.stop();
  });

  it("recovering from an outage reports running once the helper is ready, clearing the wall's error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const up = join(dir, "up");
    const wrapper = join(dir, "helper.sh");
    writeFileSync(wrapper, `#!/bin/bash\n[ -f "${up}" ] || { echo "failed to open SpyServer" >&2; exit 1; }\nexec "${FAKE}" "$@"\n`, { mode: 0o755 });
    const { engine, events } = makeEngine({}, { helperCmd: [wrapper], restartDelayMs: 20, maxRestartDelayMs: 40 });
    await engine.start(spyCfg());
    expect(await waitFor(() => events.some((e) => e.type === "error"), 2000)).toBe(true);
    const mark = events.length;
    const running = () => events.slice(mark).some((e) => e.type === "status" && e.state === "running");
    await new Promise((r) => setTimeout(r, 100));
    expect(running()).toBe(false);   // still down: the error stays up
    writeFileSync(up, "");
    expect(await waitFor(running, READY_PROVEN_MS + 2000)).toBe(true);
    await engine.stop();
  }, READY_PROVEN_MS + 5000);

  it("a retune across sources clears an old source's error once the new helper is ready", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const wrapper = join(dir, "helper.sh");
    writeFileSync(wrapper, `#!/bin/bash\ncase "$*" in *--spyserver*) echo "failed to open SpyServer" >&2; exit 1;; esac\nexec "${FAKE}" "$@"\n`, { mode: 0o755 });
    const { engine, events } = makeEngine({}, { helperCmd: [wrapper], restartDelayMs: 20, maxRestartDelayMs: 40 });
    await engine.start(spyCfg());
    expect(await waitFor(() => events.some((e) => e.type === "error"), 2000)).toBe(true);
    const mark = events.length;
    await engine.retune(rtlCfg());
    expect(await waitFor(() => events.slice(mark).some((e) => e.type === "status" && e.state === "running"), READY_PROVEN_MS + 2000)).toBe(true);
    // It never got warm, so its first warm-up may finish. It must not restart.
    expect(events.slice(mark).filter((e) => (e.type === "warmup" && e.phase === "booting") || (e.type === "status" && e.state === "stopped"))).toEqual([]);
    await engine.stop();
  }, READY_PROVEN_MS + 5000);

  it("a helper that says ready and then dies doesn't report running, so the error doesn't blink", async () => {
    const { engine, events } = makeEngine({ FAKE_WB_MODE: "crash" }, { restartDelayMs: 20, maxRestartDelayMs: 40 });
    await engine.start(spyCfg());
    expect(await waitFor(() => events.some((e) => e.type === "error"), 2000)).toBe(true);
    const mark = events.length;
    await new Promise((r) => setTimeout(r, 800));
    await engine.stop();
    expect(events.slice(mark).filter((e) => e.type === "status" && e.state === "running")).toEqual([]);
  });

  it("a helper that says ready, plays and dies never lifts the wall's error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const wrapper = join(dir, "helper.sh");
    const id = VHF_A.id;
    writeFileSync(wrapper, `#!/bin/bash
echo '{"ev":"ready"}'
read line
echo '{"ev":"open","id":"${id}","db":-3}'
echo '{"ev":"audible","id":"${id}"}'
sleep 0.05
echo '{"ev":"close","id":"${id}"}'
echo '{"ev":"audible","id":null}'
exit 3
`, { mode: 0o755 });
    const { engine, events } = makeEngine({}, { helperCmd: [wrapper], restartDelayMs: 20, maxRestartDelayMs: 40 });
    await engine.start(cfg([VHF_A]));
    await new Promise((r) => setTimeout(r, 1000));
    await engine.stop();
    const after = events.slice(events.findIndex((e) => e.type === "error"));
    expect(after.filter((e) => e.type === "active").length).toBeGreaterThan(1);   // it did play, each cycle
    let wall = initialState();
    const blinks = after.filter((e) => { wall = reduce(wall, e); return wall.error === null; });
    expect(blinks).toEqual([]);
  });

  it("once a recovered helper has proved itself, its traffic clears a stale error again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const up = join(dir, "up");
    const wrapper = join(dir, "helper.sh");
    writeFileSync(wrapper, `#!/bin/bash\n[ -f "${up}" ] || exit 1\nexec "${FAKE}" "$@"\n`, { mode: 0o755 });
    const script = `sleep:${READY_PROVEN_MS + 200}\n{"ev":"open","id":"${VHF_A.id}","db":-3}\n{"ev":"audible","id":"${VHF_A.id}"}`;
    const { engine, events } = makeEngine({ FAKE_WB_SCRIPT: script }, { helperCmd: [wrapper], restartDelayMs: 20, maxRestartDelayMs: 40, silenceTimeoutMs: READY_PROVEN_MS + 5000 });
    await engine.start(cfg([VHF_A]));
    expect(await waitFor(() => events.some((e) => e.type === "error"), 2000)).toBe(true);
    writeFileSync(up, "");
    expect(await waitFor(() => events.some((e) => e.type === "active"), READY_PROVEN_MS + 2000)).toBe(true);
    await engine.stop();
    const active = events.find((e) => e.type === "active")!;
    expect(reduce({ ...initialState(), error: "stale" }, active).error).toBeNull();
  }, READY_PROVEN_MS + 5000);

  it("a first start's traffic isn't marked unproven", async () => {
    const script = `{"ev":"open","id":"${VHF_A.id}","db":-3}`;
    const { engine, events } = makeEngine({ FAKE_WB_SCRIPT: script });
    await engine.start(cfg([VHF_A]));
    expect(await waitFor(() => events.some((e) => e.type === "active"), 2000)).toBe(true);
    await engine.stop();
    expect(reduce({ ...initialState(), error: "stale" }, events.find((e) => e.type === "active")!).error).toBeNull();
  });

  it("a healthy retune across sources sends no status, so a playing channel stays on the wall", async () => {
    const args = tmpFile("args");
    const { engine, events } = makeEngine({ FAKE_WB_ARGS_FILE: args });
    await engine.start(rtlCfg());
    await waitFor(() => lines(args).length === 1, 1000);
    const mark = events.length;
    await engine.retune(spyCfg());
    await waitFor(() => lines(args).length === 2, 1000);
    await new Promise((r) => setTimeout(r, READY_PROVEN_MS + 200));
    await engine.stop();
    expect(events.slice(mark).filter((e) => e.type === "status" && e.state === "running")).toEqual([]);
  }, READY_PROVEN_MS + 5000);

  it("the old source's backoff timer can't fire a second helper after a retune across sources", async () => {
    const args = tmpFile("args");
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const wrapper = join(dir, "helper.sh");
    writeFileSync(wrapper, `#!/bin/bash\ncase "$*" in *--spyserver*) exit 1;; esac\nexec "${FAKE}" "$@"\n`, { mode: 0o755 });
    const { engine, events } = makeEngine({ FAKE_WB_ARGS_FILE: args }, { helperCmd: [wrapper], restartDelayMs: 200 });
    await engine.start(spyCfg());
    expect(await waitFor(() => events.filter((e) => e.type === "status" && e.state === "starting").length >= 2, 1000)).toBe(true);
    await engine.retune(rtlCfg());
    await waitFor(() => lines(args).length === 1, 500);
    await new Promise((r) => setTimeout(r, 500));   // well past the 200 ms backoff, engine still running
    expect(lines(args)).toHaveLength(1);
    await engine.stop();
  });

  it("the new source's first failure is soft even after the old source failed repeatedly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const flag = join(dir, "rtl-fails");
    const wrapper = join(dir, "helper.sh");
    writeFileSync(wrapper, `#!/bin/bash\ncase "$*" in *--spyserver*) exit 1;; esac\n[ -f "${flag}" ] && exit 1\nexec "${FAKE}" "$@"\n`, { mode: 0o755 });
    writeFileSync(flag, "");
    const { engine, events } = makeEngine({}, { helperCmd: [wrapper], restartDelayMs: 300 });
    await engine.start(spyCfg());
    expect(await waitFor(() => events.some((e) => e.type === "error"), 2000)).toBe(true);
    const mark = events.length;
    await engine.retune(rtlCfg());
    expect(await waitFor(() => events.slice(mark).some((e) => e.type === "status" && e.state === "starting"), 1000)).toBe(true);
    expect(events.slice(mark).filter((e) => e.type === "error")).toEqual([]);
    await engine.stop();
  });

  it("a warm engine crossing sources during backoff replays no warm-up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-"));
    const up = join(dir, "up");
    const wrapper = join(dir, "helper.sh");
    writeFileSync(wrapper, `#!/bin/bash\ncase "$*" in *--spyserver*) exit 1;; esac\nexec "${FAKE}" "$@"\n`, { mode: 0o755 });
    const { engine, events } = makeEngine({ UP: up }, { helperCmd: [wrapper], restartDelayMs: 300 });
    await engine.start(rtlCfg());
    expect(await waitFor(() => events.some((e) => e.type === "warmup" && e.phase === "ready"), 4000)).toBe(true);
    await engine.retune(spyCfg());
    expect(await waitFor(() => events.some((e) => e.type === "status" && e.state === "starting"), 1000)).toBe(true);
    const mark = events.length;
    await engine.retune(rtlCfg());
    await new Promise((r) => setTimeout(r, 1800));
    expect(events.slice(mark).filter((e) => e.type === "warmup")).toEqual([]);
    await engine.stop();
  });

  it("an HF retune during a SpyServer outage waits for the backoff: no restart, no state change", async () => {
    const args = tmpFile("args");
    const hfTune = (centerHz: number) => cfg([], { spyserver: SPY, fixedCenterHz: centerHz, windowBandwidthHz: 600_000, flatBandwidthHz: 600_000 });
    const { engine, events } = makeEngine({ FAKE_WB_ARGS_FILE: args, FAKE_WB_MODE: "nodevice" }, { restartDelayMs: 1_000 });
    await engine.start(hfTune(5_952_500));
    expect(await waitFor(() => events.filter((e) => e.type === "status" && e.state === "starting").length >= 2, 1000)).toBe(true);
    const mark = events.length;
    await engine.retune(hfTune(7_402_500));
    await new Promise((r) => setTimeout(r, 200));
    expect(lines(args)).toHaveLength(1);
    expect(events.slice(mark).filter((e) => e.type === "status" || e.type === "warmup")).toEqual([]);
    await engine.stop();
  });

  it("a SpyServer exit's reason reaches the error event", async () => {
    const reason = "SpyServer: no control (another client holds the radio)";
    const { engine, events } = makeEngine({ FAKE_WB_MODE: "crash", FAKE_WB_STDERR: reason });
    await engine.start(spyCfg());
    expect(await waitFor(() => events.some((e) => e.type === "error"), 2000)).toBe(true);
    await engine.stop();
    const err = events.find((e) => e.type === "error");
    expect(err?.type === "error" && err.message).toContain("another client");
  });
});

describe("WidebandEngine AirPlay speaker handoff", () => {
  it("sends the speaker command and resolves on the helper's ack", async () => {
    const cmds = tmpFile("cmds");
    const { engine } = makeEngine({ FAKE_WB_CMDS_FILE: cmds });
    await engine.start(cfg([VHF_A]));
    await waitFor(() => lines(cmds).some((l) => l.includes('"cmd":"tune"')), 1000);
    await engine.setSpeakerReleased(true);
    await engine.setSpeakerReleased(false);
    await engine.stop();
    const speaker = lines(cmds).filter((l) => l.includes('"cmd":"speaker"'));
    expect(speaker).toEqual(['{"cmd":"speaker","on":false}', '{"cmd":"speaker","on":true}']);
  });

  it("a helper spawned while AirPlay has the card starts without it", async () => {
    const args = tmpFile("args");
    const { engine } = makeEngine({ FAKE_WB_ARGS_FILE: args });
    await engine.setSpeakerReleased(true);   // no helper yet: just remembered
    await engine.start(cfg([VHF_A]));
    await waitFor(() => lines(args).length > 0, 1000);
    await engine.stop();
    expect(lines(args)[0]).toContain("--speaker-released");
  });
});
