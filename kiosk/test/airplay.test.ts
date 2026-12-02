import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { AirplayReceiver, shairportConf } from "../src/backend/airplay.js";

class FakeChild extends EventEmitter {
  stderr = new PassThrough();
  killed: string[] = [];
  kill(sig: string): boolean {
    this.killed.push(sig);
    setImmediate(() => this.emit("close", null, sig));
    return true;
  }
}

let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });

function make() {
  dir = mkdtempSync(join(tmpdir(), "airplay-"));
  const children: FakeChild[] = [];
  const spawns: string[][] = [];
  const speaker: boolean[] = [];
  const boost: number[] = [];   // volumeBoostDb() as releaseSpeaker sees it
  const rx: AirplayReceiver = new AirplayReceiver({
    port: 8080,
    confDir: dir,
    releaseSpeaker: async (r) => { speaker.push(r); boost.push(rx.volumeBoostDb()); },
    spawn: (cmd, args) => { spawns.push([cmd, ...args]); const c = new FakeChild(); children.push(c); return c as unknown as ChildProcess; },
    log: () => {},
  });
  return { rx, children, spawns, speaker, boost };
}
const ON = { enabled: true, name: "Kerchunk", niceness: 19, volumeRangeDb: 30, gainDb: 8 };
const SINK = "plughw:CARD=PCH,DEV=0";

describe("AirplayReceiver", () => {
  it("writes the config and starts shairport-sync niced when enabled", async () => {
    const { rx, spawns } = make();
    await rx.apply(ON, SINK);
    expect(spawns).toEqual([["nice", "-n", "19", "shairport-sync", "-c", join(dir, "shairport-sync.conf")]]);
    const conf = readFileSync(join(dir, "shairport-sync.conf"), "utf8");
    expect(conf).toContain(`output_device = "${SINK}"`);
    expect(conf).toContain("http://127.0.0.1:8080/api/airplay/play");
    expect(conf).toContain('wait_for_completion = "yes"');
    expect(rx.status()).toMatchObject({ enabled: true, running: true, playing: false, blocked: false });
  });

  it("does nothing while disabled, and a repeat apply doesn't restart it", async () => {
    const { rx, spawns } = make();
    await rx.apply(undefined, SINK);
    expect(spawns).toHaveLength(0);
    await rx.apply(ON, SINK);
    await rx.apply(ON, SINK);
    expect(spawns).toHaveLength(1);
  });

  it("play releases the card, stop takes it back", async () => {
    const { rx, speaker } = make();
    await rx.apply(ON, SINK);
    expect(await rx.onPlay()).toBe(true);
    expect(rx.status().playing).toBe(true);
    await rx.onStop();
    expect(speaker).toEqual([true, false]);
  });

  it("weather wins: blocking stops the receiver mid-play and gives the scanner its card", async () => {
    const { rx, children, spawns, speaker } = make();
    await rx.apply(ON, SINK);
    await rx.onPlay();
    await rx.setBlocked(true);
    expect(children[0]!.killed).toEqual(["SIGTERM"]);
    expect(speaker).toEqual([true, false]);
    expect(rx.status()).toMatchObject({ running: false, playing: false, blocked: true });
    expect(await rx.onPlay()).toBe(false);   // a late hook is refused
    await rx.setBlocked(false);
    expect(spawns).toHaveLength(2);           // back once weather ends
  });

  it("an unexpected exit hands the card back and restarts after a backoff", async () => {
    vi.useFakeTimers();
    const { rx, children, spawns, speaker } = make();
    await rx.apply(ON, SINK);
    await rx.onPlay();
    children[0]!.emit("close", 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(speaker).toEqual([true, false]);
    expect(spawns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawns).toHaveLength(2);
  });

  it("carries gainDb only while the phone plays, and drops it when weather takes the card", async () => {
    const { rx, boost } = make();
    await rx.apply(ON, SINK);
    expect(rx.volumeBoostDb()).toBe(0);
    await rx.onPlay();
    await rx.onStop();
    await rx.onPlay();
    await rx.setBlocked(true);
    expect(boost).toEqual([8, 0, 8, 0]);
    expect(rx.volumeBoostDb()).toBe(0);
  });

  it("narrows the phone's volume range to the configured dB", () => {
    expect(shairportConf(ON, SINK, 9090)).toMatch(/^\s*volume_range_db = 30;$/m);
    expect(shairportConf({ ...ON, volumeRangeDb: 45 }, SINK, 9090)).toMatch(/^\s*volume_range_db = 45;$/m);
  });

  it("the hooks carry no quoting, since shairport-sync runs them without a shell", () => {
    const conf = shairportConf(ON, SINK, 9090);
    const hooks = conf.split("\n").filter((l) => l.includes("run_this"));
    expect(hooks).toHaveLength(2);
    for (const h of hooks) expect(h.slice(h.indexOf('"') + 1, h.lastIndexOf('"'))).not.toMatch(/['"]/);
  });
});
