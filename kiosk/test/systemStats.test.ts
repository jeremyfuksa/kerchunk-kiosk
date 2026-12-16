import { describe, it, expect, vi } from "vitest";
import { SystemStats, classifySystemAlerts, procStatTicks, classifyHealth, parseGetThrottled, type SystemSample, type HealthInput } from "../src/backend/systemStats.js";
import { configSchema, thermalSchema, thermalLimits } from "../src/backend/config/schema.js";

const STAT = "1234 (python3 (gr)) S 1 1 1 0 -1 4194304 0 0 0 0 5000 2500 0 0 20 0 12 0 100 0 0 18446744073709551615";

describe("SystemStats", () => {
  it("parses helper ticks past a comm field containing spaces and parens", () => {
    expect(procStatTicks(STAT)).toBe(7500);
  });
  it("samples a ring with helper cpu derived from tick deltas", async () => {
    let ticks = 5000;
    const files: Record<string, () => string> = {
      "/proc/77/stat": () => `77 (x) S 1 1 1 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 12 0 100 0 0 1`,
      "/proc/77/status": () => "VmRSS:\t  204800 kB",
    };
    const s = new SystemStats({
      helperPid: () => 77,
      openCount: () => 3,
      dataDir: "/tmp",
      intervalMs: 999999,
      readFile: (p) => {
        const f = files[p];
        if (!f) throw new Error("nope");
        return f();
      },
    });
    s.start();                       // first sample: no delta yet
    ticks += 250;                    // 2.5 s of CPU across a fake gap
    await new Promise((r) => setTimeout(r, 30));
    (s as unknown as { sample(): void }).sample();
    const { now, ring } = s.snapshot();
    s.stop();
    expect(ring.length).toBe(2);
    expect(now!.helperRssMb).toBe(200);
    expect(now!.openCount).toBe(3);
    expect(now!.helperCpuPct).toBeGreaterThan(100); // 2.5 s of ticks in ~30 ms
    expect(now!.tempC === null || typeof now!.tempC === "number").toBe(true);
  });
});

describe("classifySystemAlerts", () => {
  const base: SystemSample = {
    ts: 1, cpuPct: 10, helperCpuPct: 20, helperRssMb: 100, load1: 1,
    memUsedPct: 40, backendRssMb: 100, tempC: 50, throttled: false,
    diskFreeMb: 10_000, openCount: 1,
  };
  // A sustained window of identical samples (the common case): every sample in
  // the debounce window breaches, so the alert is allowed to raise.
  const win = (over: Partial<SystemSample>, n = 4): SystemSample[] =>
    Array.from({ length: n }, (_, i) => ({ ...base, ts: i + 1, ...over }));
  const classify = (over: Partial<SystemSample>) => {
    const w = win(over);
    return classifySystemAlerts(w[w.length - 1]!, w);
  };

  it("does NOT alert at the box's normal steady-state temperature (~82-83°C)", () => {
    // The motivating bug: the old 82°C line sat right on normal and fired 24/7.
    expect(classify({ tempC: 82 })).toEqual([]);
    expect(classify({ tempC: 83 })).toEqual([]);
    expect(classify({ tempC: 86 })).toEqual([]);
  });
  it("raises attention only once sustained at/above 87°C", () => {
    expect(classify({ tempC: 88 })[0]).toMatchObject({ id: "temperature-high", severity: "attention" });
  });
  it("raises severe at/above 90°C (aligned with safetyMode)", () => {
    expect(classify({ tempC: 91 }).some((a) => a.id === "temperature-critical" && a.severity === "severe")).toBe(true);
  });
  it("debounces: a single hot sample in the window does not raise", () => {
    const w = [{ ...base, tempC: 83 }, { ...base, tempC: 83 }, { ...base, tempC: 91 }];
    expect(classifySystemAlerts(w[2]!, w).some((a) => a.id.startsWith("temperature-"))).toBe(false);
  });
  it("never raises a temperature alert from throttling alone (decoupled)", () => {
    // An idle Intel core dropping its clock is normal, not heat.
    expect(classify({ tempC: 50, throttled: true }).some((a) => a.id.startsWith("temperature-"))).toBe(false);
  });
  it("treats a hot DSP helper as normal, not a CPU-saturation alarm", () => {
    // The helper at 250-600% is its expected state; cold-start bursts included.
    expect(classify({ helperCpuPct: 590, cpuPct: 40, tempC: 50 }).some((a) => a.id === "cpu-saturated")).toBe(false);
  });
  it("raises CPU saturation only on sustained whole-machine load", () => {
    expect(classify({ cpuPct: 96 }).some((a) => a.id === "cpu-saturated")).toBe(true);
  });
  it("reserves severe warnings for disk/memory machine-risk conditions", () => {
    expect(classify({ diskFreeMb: 300 }).some((a) => a.id === "disk-critical")).toBe(true);
    expect(classify({ memUsedPct: 96 }).some((a) => a.id === "memory-critical")).toBe(true);
  });
});

describe("classifyHealth", () => {
  const sample = (over: Partial<SystemSample> = {}): SystemSample => ({
    ts: 1, cpuPct: 40, helperCpuPct: 250, helperRssMb: 200, load1: 8,
    memUsedPct: 50, backendRssMb: 120, tempC: 83, throttled: false,
    diskFreeMb: 10_000, openCount: 3, ...over,
  });
  const input = (over: Partial<HealthInput> = {}): HealthInput => ({
    now: sample(), engineState: "running", warmed: true, safetyMode: false,
    helperRestartsRecent: 0, msSinceStart: 120_000, ...over,
  });

  it("a dead weather radio is TROUBLE, and says SAME alerts are off", () => {
    const h = classifyHealth(input({ sameDown: true }));
    expect(h.verdict).toBe("trouble");
    expect(h.reason).toMatch(/SAME alerts are off/);
  });

  it("a hot, busy, scanning box is HEALTHY (hot by design)", () => {
    const h = classifyHealth(input({ now: sample({ tempC: 83, helperCpuPct: 300 }) }));
    expect(h.verdict).toBe("healthy");
  });
  it("engine error is TROUBLE", () => {
    expect(classifyHealth(input({ engineState: "error" })).verdict).toBe("trouble");
  });
  it("engine stopped is TROUBLE", () => {
    expect(classifyHealth(input({ engineState: "stopped" })).verdict).toBe("trouble");
  });
  it("helper crash-loop (>=2 recent restarts) is TROUBLE", () => {
    expect(classifyHealth(input({ helperRestartsRecent: 2 })).verdict).toBe("trouble");
  });
  it("not warmed past the grace window is TROUBLE", () => {
    expect(classifyHealth(input({ warmed: false, msSinceStart: 120_000 })).verdict).toBe("trouble");
  });
  it("not warmed but still within the grace window is STRESSED (warming up)", () => {
    const h = classifyHealth(input({ warmed: false, msSinceStart: 5_000 }));
    expect(h.verdict).toBe("stressed");
    expect(h.reason.toLowerCase()).toContain("warm");
  });
  it("safetyMode active is STRESSED", () => {
    expect(classifyHealth(input({ safetyMode: true })).verdict).toBe("stressed");
  });
  it("a single recent (recovered) helper restart is STRESSED", () => {
    expect(classifyHealth(input({ helperRestartsRecent: 1 })).verdict).toBe("stressed");
  });
  it("sustained throttling is STRESSED", () => {
    expect(classifyHealth(input({ now: sample({ throttled: true }) })).verdict).toBe("stressed");
  });
  it("worst-first precedence: error wins over a stressed signal", () => {
    expect(classifyHealth(input({ engineState: "error", safetyMode: true })).verdict).toBe("trouble");
  });
  it("every verdict carries a non-empty plain reason", () => {
    for (const h of [
      classifyHealth(input()),
      classifyHealth(input({ safetyMode: true })),
      classifyHealth(input({ engineState: "stopped" })),
    ]) expect(h.reason.length).toBeGreaterThan(0);
  });
  it("a starting engine that isn't warmed yet reads STRESSED (warming up)", () => {
    const h = classifyHealth(input({ engineState: "starting", warmed: false, msSinceStart: 3_000 }));
    expect(h.verdict).toBe("stressed");
    expect(h.reason.toLowerCase()).toContain("warm");
  });
});

describe("thermal limits (#377)", () => {
  it("default to the MacBook's 90/78, and accept the Pi's 75/68", () => {
    expect(thermalLimits(undefined)).toEqual({ tripC: 90, recoverC: 78 });
    expect(thermalLimits({ tripC: 75, recoverC: 68 })).toEqual({ tripC: 75, recoverC: 68 });
  });

  it("the schema requires recover below trip", () => {
    expect(configSchema.shape.thermal.unwrap()).toBe(thermalSchema);
    expect(thermalSchema.safeParse({ tripC: 75, recoverC: 68 }).success).toBe(true);
    expect(thermalSchema.safeParse({ tripC: 75, recoverC: 75 }).success).toBe(false);
    expect(thermalSchema.safeParse({ tripC: 75, recoverC: 80 }).success).toBe(false);
    // Only tripC on a Pi: the default recover (78) is above it, so it is refused, not half-applied.
    expect(thermalSchema.safeParse({ tripC: 75 }).success).toBe(false);
  });

  const at = (tempC: number): SystemSample[] => Array.from({ length: 4 }, (_, i) => ({
    ts: i + 1, cpuPct: 10, helperCpuPct: 20, helperRssMb: 100, load1: 1,
    memUsedPct: 40, backendRssMb: 100, tempC, throttled: false, diskFreeMb: 10_000, openCount: 1,
  }));
  const temps = (tempC: number, tripC?: number) =>
    classifySystemAlerts(at(tempC)[3]!, at(tempC), tripC).map((a) => a.id).filter((id) => id.startsWith("temperature-"));

  it("alerts follow the trip: MacBook 87/90, Pi 72/75", () => {
    expect(temps(86)).toEqual([]);
    expect(temps(87)).toEqual(["temperature-high"]);
    expect(temps(90)).toEqual(["temperature-critical"]);
    expect(temps(71, 75)).toEqual([]);
    expect(temps(72, 75)).toEqual(["temperature-high"]);
    expect(temps(75, 75)).toEqual(["temperature-critical"]);
  });
});

describe("Pi throttle flags (#377)", () => {
  it("decodes vcgencmd get_throttled", () => {
    expect(parseGetThrottled("throttled=0x0\n")).toEqual({ underVoltage: false, throttled: false, underVoltageSinceBoot: false });
    expect(parseGetThrottled("throttled=0x50005\n")).toEqual({ underVoltage: true, throttled: true, underVoltageSinceBoot: true });
    expect(parseGetThrottled("throttled=0x8\n")!.throttled).toBe(true);   // soft temperature limit
    expect(parseGetThrottled("throttled=0x10000\n")).toEqual({ underVoltage: false, throttled: false, underVoltageSinceBoot: true });
    expect(parseGetThrottled("VCHI initialization failed")).toBeNull();
  });

  const stats = (readPiThrottle: () => Promise<string | null>, intel?: string) => new SystemStats({
    helperPid: () => null, openCount: () => 0, dataDir: "/tmp", intervalMs: 999_999,
    readFile: (p) => { if (intel !== undefined && p.endsWith("core_throttle_count")) return intel; throw new Error("nope"); },
    readPiThrottle,
  });
  const sampleNow = async (s: SystemStats) => {
    (s as unknown as { sample(): void }).sample();
    await new Promise((r) => setTimeout(r, 5));
    (s as unknown as { sample(): void }).sample();   // flags are one sample behind
    return s.snapshot().now!;
  };

  it("a Pi reports its firmware flags, and under-voltage raises an alert and STRESSED", async () => {
    const now = await sampleNow(stats(async () => "throttled=0x50005\n"));
    expect(now).toMatchObject({ throttled: true, underVoltage: true, underVoltageSinceBoot: true });
    expect(classifySystemAlerts(now).map((a) => a.id)).toContain("power-undervoltage");
    expect(classifyHealth({ now, engineState: "running", warmed: true, safetyMode: false, helperRestartsRecent: 0, msSinceStart: 120_000 }).reason)
      .toMatch(/under-voltage/);
  });

  it("past under-voltage is an attention alert only", async () => {
    const now = await sampleNow(stats(async () => "throttled=0x10000\n"));
    expect(classifySystemAlerts(now).map((a) => a.id).filter((id) => id.startsWith("power-"))).toEqual(["power-undervoltage-seen"]);
  });

  it("not a Pi: throttled stays null, and vcgencmd is asked only once", async () => {
    const read = vi.fn(async () => null);
    const s = stats(read);
    const now = await sampleNow(s);
    (s as unknown as { sample(): void }).sample();
    expect(now.throttled).toBeNull();
    expect(now.underVoltage).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("an Intel counter wins: vcgencmd is never run", async () => {
    const read = vi.fn(async () => "throttled=0x5\n");
    const now = await sampleNow(stats(read, "3"));
    expect(now.throttled).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});
