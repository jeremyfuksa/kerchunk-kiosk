import { readFileSync, readdirSync, statfsSync } from "node:fs";
import { execFile } from "node:child_process";
import os from "node:os";
import type { EngineState } from "./engine/ScannerEngine.js";

// Host health (ROADMAP Idea 16): the machine under stress, made visible.
// The motivating symptom was "it sometimes spikes and nothing says why" —
// so the headline stat is the DSP HELPER's own CPU, correlated with what
// the radio was doing (open channels), not just generic gauges. Sampled
// every few seconds into a short ring so spikes survive long enough to be
// seen; everything platform-specific degrades to null, never throws.

export interface SystemSample {
  ts: number;
  cpuPct: number;            // whole-machine, all cores normalized to 100
  helperCpuPct: number | null; // the DSP helper process (the usual suspect)
  helperRssMb: number | null;
  load1: number;
  memUsedPct: number;
  backendRssMb: number;
  tempC: number | null;      // hottest thermal zone
  throttled: boolean | null; // held back by heat: Intel's throttle counter ticked, or a Pi's firmware flags
  /** Pi only (vcgencmd get_throttled bit 0): the supply is under-voltage right now. */
  underVoltage?: boolean | null;
  /** Pi only (bit 16): under-voltage happened at some point since boot. */
  underVoltageSinceBoot?: boolean | null;
  diskFreeMb: number | null; // the writable partition (history.db lives here)
  openCount: number;         // channels open at sample time (the correlation)
}

export interface SystemAlert {
  id: string;
  severity: "attention" | "severe";
  title: string;
  message: string;
  help: string;
}

// Temperature alerts follow config.thermal (#377), the same line the engine's
// safetyMode (server.ts) trips at: critical at tripC, "running hot" this far
// below it. On the MacBook (90 °C) that is 87 °C, clear of its normal
// 82-83 °C steady state; the old 82 °C line fired around the clock.
export const TEMP_HIGH_MARGIN_C = 3;
const DEFAULT_TRIP_C = 90;

/** Pi firmware throttle word (vcgencmd get_throttled), decoded. */
export interface PiThrottle { underVoltage: boolean; throttled: boolean; underVoltageSinceBoot: boolean }
export function parseGetThrottled(out: string): PiThrottle | null {
  const m = /throttled=(0x[0-9a-f]+|\d+)/i.exec(out);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  return {
    underVoltage: (v & 0x1) !== 0,
    // bit 1 ARM frequency capped, bit 2 throttled, bit 3 soft temperature limit.
    throttled: (v & 0xe) !== 0,
    underVoltageSinceBoot: (v & 0x10000) !== 0,
  };
}
// Debounce: a load-driven metric must breach across this many consecutive
// samples (~7.5s at the 2.5s cadence) before it raises, so a single hot
// reading or a cold-start burst can't flap the banner on and off.
const SUSTAIN_SAMPLES = 3;

/** True only if `pred` holds across the whole recent debounce window. Requires
 *  a FULL window: with fewer than SUSTAIN_SAMPLES readings (the first ~7.5 s
 *  after boot) a single hot sample must not raise, which is the debounce's
 *  whole point. */
function sustained(recent: SystemSample[], pred: (s: SystemSample) => boolean): boolean {
  if (recent.length < SUSTAIN_SAMPLES) return false;
  return recent.slice(-SUSTAIN_SAMPLES).every(pred);
}

/**
 * Turn raw host telemetry into operator-facing, self-clearing alerts.
 *
 * `recent` is the trailing telemetry window (oldest→newest, `now` last); the
 * fast, load-driven signals (temperature, CPU) only fire when the breach is
 * *sustained* across it. Slow-moving signals (disk, memory) read `now`
 * directly. Defaulting `recent` to `[now]` keeps single-sample callers working.
 */
export function classifySystemAlerts(
  now: SystemSample | null,
  recent: SystemSample[] = now ? [now] : [],
  tripC: number = DEFAULT_TRIP_C,
): SystemAlert[] {
  if (!now) return [];
  const alerts: SystemAlert[] = [];
  const TEMP_CRITICAL_C = tripC;
  const TEMP_HIGH_C = tripC - TEMP_HIGH_MARGIN_C;

  // Temperature is driven purely by the reading. Throttling is NOT a trigger —
  // an idle Intel core dropping its clock is normal power management, not heat —
  // it only annotates the message when the temperature is independently high.
  if (sustained(recent, (s) => s.tempC !== null && s.tempC >= TEMP_CRITICAL_C)) alerts.push({
    id: "temperature-critical", severity: "severe", title: "Machine temperature critical",
    message: `${now.tempC?.toFixed(1) ?? "Unknown"}°C; hardware is at risk.`,
    help: "Check airflow immediately. Stop Close Call or shut down the machine if temperature keeps rising.",
  });
  else if (sustained(recent, (s) => s.tempC !== null && s.tempC >= TEMP_HIGH_C)) alerts.push({
    id: "temperature-high", severity: "attention", title: "Machine is running hot",
    message: `${now.tempC?.toFixed(1) ?? "Unknown"}°C${now.throttled ? " and CPU throttling detected" : ""}.`,
    help: "Check vents and fans. Consider disabling Close Call sweeps until it cools.",
  });
  if (now.underVoltage === true) alerts.push({
    id: "power-undervoltage", severity: "severe", title: "Power supply too weak",
    message: "The supply voltage is low right now, so the CPU is slowed and USB radios may drop out.",
    help: "Use the official 5.1 V 3 A supply and a short, thick cable. Power the radios from a powered hub.",
  });
  else if (now.underVoltageSinceBoot === true) alerts.push({
    id: "power-undervoltage-seen", severity: "attention", title: "Power supply dipped",
    message: "The supply voltage went low at least once since boot.",
    help: "Check the supply and cable. A dip under load usually means the supply is marginal.",
  });
  if (now.diskFreeMb !== null && now.diskFreeMb < 512) alerts.push({
    id: "disk-critical", severity: "severe", title: "Storage almost full",
    message: `${now.diskFreeMb} MB remains; history writes may fail.`,
    help: "Remove old files or expand storage immediately.",
  });
  else if (now.diskFreeMb !== null && now.diskFreeMb < 2048) alerts.push({
    id: "disk-low", severity: "attention", title: "Storage running low",
    message: `${(now.diskFreeMb / 1024).toFixed(1)} GB remains.`,
    help: "Review retained history and free space before recording stops.",
  });
  if (now.memUsedPct >= 95) alerts.push({
    id: "memory-critical", severity: "severe", title: "Memory critically high",
    message: `${now.memUsedPct}% of memory is in use.`,
    help: "Restart the radio backend if memory keeps climbing.",
  });
  else if (now.memUsedPct >= 88) alerts.push({
    id: "memory-high", severity: "attention", title: "Memory usage high",
    message: `${now.memUsedPct}% of memory is in use.`,
    help: "Watch for continued growth; restart the backend if it does not recover.",
  });
  // Whole-machine saturation only. The DSP helper sitting at 250-600% is its
  // expected state (12 lanes across 8 threads, bursts on cold start), so
  // helper% is reported for context but is not itself an alarm.
  if (sustained(recent, (s) => s.cpuPct >= 95)) alerts.push({
    id: "cpu-saturated", severity: "attention", title: "Radio processing saturated",
    message: `CPU ${now.cpuPct}%${now.helperCpuPct === null ? "" : `; DSP helper ${now.helperCpuPct}%`}.`,
    help: "Disable Close Call sweep ranges if scanning becomes unstable.",
  });
  return alerts;
}

// Grace period after engine start before "not warmed" counts as broken rather
// than merely starting up — a normal cold boot reads STRESSED, not TROUBLE.
const WARMUP_GRACE_MS = 60_000;

export interface HealthInput {
  now: SystemSample;
  engineState: EngineState;
  warmed: boolean;
  safetyMode: boolean;
  /** Engine `error` events in the recent trailing window (server-tallied). */
  helperRestartsRecent: number;
  /** Wall-clock ms since the engine last (re)started. */
  msSinceStart: number;
  sameDown?: boolean;
}

export interface HealthVerdict {
  verdict: "healthy" | "stressed" | "trouble";
  reason: string;
}

/**
 * Mission-capability verdict: "is the radio working?" — not "how much CPU is
 * free." Worst-first; first match wins. Pure. See the 2026-06-09 spec.
 */
export function classifyHealth(i: HealthInput): HealthVerdict {
  // TROUBLE — the radio is not doing its job.
  if (i.sameDown) return { verdict: "trouble", reason: "Weather radio is down, so SAME alerts are off." };
  if (i.engineState === "error") return { verdict: "trouble", reason: "Scanner engine error." };
  if (i.engineState === "stopped") return { verdict: "trouble", reason: "Scanner engine stopped." };
  if (i.helperRestartsRecent >= 2) return { verdict: "trouble", reason: "DSP helper keeps crashing." }; // >=2 = crash-loop; a single recovered restart is only STRESSED (below)
  if (!i.warmed && i.msSinceStart >= WARMUP_GRACE_MS) {
    return { verdict: "trouble", reason: "Scanner never finished warming up." };
  }

  // STRESSED — working, but under duress. (engineState "running"/"starting"
  // fall through to here; a "starting" engine reads "Warming up…" via !warmed.)
  if (!i.warmed) return { verdict: "stressed", reason: "Warming up…" };
  // Deliberately names no specific feature: safetyMode only *forces* Close Call
  // and sweeps off, and both are usually already off, so "Close Call paused"
  // read as a lie on a box that never had it on.
  if (i.safetyMode) return { verdict: "stressed", reason: "Running hot — thermal protection active." };
  if (i.now.underVoltage === true) return { verdict: "stressed", reason: "Power supply too weak (under-voltage)." };
  if (i.now.throttled === true) return { verdict: "stressed", reason: "CPU thermal-throttling." };
  if (i.helperRestartsRecent >= 1) return { verdict: "stressed", reason: "DSP helper restarted recently." };

  // HEALTHY — running, warmed, coping. Hot-by-design lands here.
  return { verdict: "healthy", reason: "Scanning normally." };
}

export interface SystemStatsOptions {
  /** The DSP helper's pid right now (null when not running). */
  helperPid: () => number | null;
  /** Channels currently open (engine activity, for spike correlation). */
  openCount: () => number;
  dataDir: string;
  intervalMs?: number;
  ringSize?: number;
  /** Injectable for tests. */
  readFile?: (path: string) => string;
  /** Called after each sample; used for temporary machine self-protection. */
  onSample?: (sample: SystemSample) => void;
  /** The thermal trip point (config.thermal.tripC), read at each snapshot. */
  tripC?: () => number;
  /** Runs `vcgencmd get_throttled` and resolves its stdout, or null on failure. Injectable for tests. */
  readPiThrottle?: () => Promise<string | null>;
}

const defaultReadPiThrottle = (): Promise<string | null> => new Promise((resolve) => {
  // Needs /dev/vcio_gencmd, group video (the Pi setup adds kerchunk to it).
  execFile("vcgencmd", ["get_throttled"], { timeout: 2_000 }, (err, stdout) => resolve(err ? null : stdout));
});

const CLK_TCK = 100; // Linux USER_HZ; constant on every platform we run on

export class SystemStats {
  private readonly opts: Required<SystemStatsOptions>;
  private ring: SystemSample[] = [];
  private timer: NodeJS.Timeout | null = null;
  private lastCpu: { idle: number; total: number } | null = null;
  private lastHelper: { ticks: number; at: number; pid: number } | null = null;
  private lastThrottleCount: number | null = null;
  /** Latest Pi firmware flags; refreshed asynchronously, one sample behind. */
  private pi: PiThrottle | null = null;
  /** "no": not a Pi (vcgencmd missing or refused), stop asking. */
  private piState: "unknown" | "yes" | "no" = "unknown";
  private piBusy = false;

  constructor(opts: SystemStatsOptions) {
    this.opts = {
      intervalMs: 2_500,
      ringSize: 120,           // ~5 minutes
      readFile: (p) => readFileSync(p, "utf8"),
      onSample: () => {},
      tripC: () => DEFAULT_TRIP_C,
      readPiThrottle: defaultReadPiThrottle,
      ...opts,
    };
  }

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), this.opts.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  snapshot(): { now: SystemSample | null; ring: SystemSample[]; alerts: SystemAlert[] } {
    const now = this.ring[this.ring.length - 1] ?? null;
    return { now, ring: this.ring, alerts: classifySystemAlerts(now, this.ring, this.opts.tripC()) };
  }

  /** The temperature lines System health draws against (config.thermal). */
  limits(): { tripC: number; warnC: number } {
    const tripC = this.opts.tripC();
    return { tripC, warnC: tripC - TEMP_HIGH_MARGIN_C };
  }

  private sample(): void {
    const ts = Date.now();
    const sample: SystemSample = {
      ts,
      cpuPct: this.cpuPct(),
      ...this.helper(ts),
      load1: os.loadavg()[0] ?? 0,
      memUsedPct: Math.round(100 * (1 - os.freemem() / os.totalmem())),
      backendRssMb: Math.round(process.memoryUsage().rss / 1048576),
      tempC: this.tempC(),
      ...this.throttleState(),
      diskFreeMb: this.diskFreeMb(),
      openCount: this.opts.openCount(),
    };
    this.ring.push(sample);
    if (this.ring.length > this.opts.ringSize) this.ring.shift();
    this.opts.onSample(sample);
  }

  private cpuPct(): number {
    const cpus = os.cpus();
    let idle = 0; let total = 0;
    for (const c of cpus) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    const prev = this.lastCpu;
    this.lastCpu = { idle, total };
    if (!prev || total === prev.total) return 0;
    return Math.round(100 * (1 - (idle - prev.idle) / (total - prev.total)));
  }

  private helper(ts: number): { helperCpuPct: number | null; helperRssMb: number | null } {
    const pid = this.opts.helperPid();
    if (!pid) { this.lastHelper = null; return { helperCpuPct: null, helperRssMb: null }; }
    try {
      // /proc/<pid>/stat fields 14+15 (utime+stime) — but the comm field
      // can contain spaces, so parse from after the closing paren.
      const stat = this.opts.readFile(`/proc/${pid}/stat`);
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ticks = Number(after[11]) + Number(after[12]);
      const prev = this.lastHelper;
      this.lastHelper = { ticks, at: ts, pid };
      let pct: number | null = null;
      if (prev && prev.pid === pid && ts > prev.at) {
        pct = Math.round(100 * ((ticks - prev.ticks) / CLK_TCK) / ((ts - prev.at) / 1000));
      }
      const rssKb = /VmRSS:\s+(\d+)/.exec(this.opts.readFile(`/proc/${pid}/status`))?.[1];
      return { helperCpuPct: pct, helperRssMb: rssKb ? Math.round(Number(rssKb) / 1024) : null };
    } catch {
      this.lastHelper = null;
      return { helperCpuPct: null, helperRssMb: null };
    }
  }

  private tempC(): number | null {
    try {
      let max: number | null = null;
      for (const z of readdirSync("/sys/class/thermal")) {
        if (!z.startsWith("thermal_zone")) continue;
        const v = Number(this.opts.readFile(`/sys/class/thermal/${z}/temp`).trim());
        if (Number.isFinite(v) && v > 1000) max = Math.max(max ?? 0, v / 1000);
      }
      return max === null ? null : Math.round(max * 10) / 10;
    } catch { return null; }
  }

  private throttleState(): Pick<SystemSample, "throttled" | "underVoltage" | "underVoltageSinceBoot"> {
    const intel = this.throttled();
    if (intel !== null) return { throttled: intel };
    // No Intel counter: a Pi reports through its firmware instead.
    this.refreshPi();
    if (this.piState !== "yes" || !this.pi) return { throttled: null };
    return this.pi;
  }

  private refreshPi(): void {
    if (this.piState === "no" || this.piBusy) return;
    this.piBusy = true;
    void this.opts.readPiThrottle().then((out) => {
      const parsed = out === null ? null : parseGetThrottled(out);
      if (parsed) { this.pi = parsed; this.piState = "yes"; }
      else if (this.piState === "unknown") this.piState = "no";
      // A Pi that answered before keeps its last flags through a failed read.
    }).catch(() => { if (this.piState === "unknown") this.piState = "no"; })
      .finally(() => { this.piBusy = false; });
  }

  private throttled(): boolean | null {
    // Real thermal-throttle EVENTS, not idle clock-scaling. The kernel bumps
    // core_throttle_count only when a core is actually held back by heat; we
    // report true when it ticked up since the last sample. The previous
    // heuristic (current clock < 70% of max) flagged normal Intel SpeedStep
    // idling as throttling and flapped every sample. Absent on hardware
    // without the counter (degrades to null).
    try {
      const count = Number(this.opts.readFile(
        "/sys/devices/system/cpu/cpu0/thermal_throttle/core_throttle_count").trim());
      if (!Number.isFinite(count)) return null;
      const prev = this.lastThrottleCount;
      this.lastThrottleCount = count;
      return prev === null ? false : count > prev;
    } catch { return null; }
  }

  private diskFreeMb(): number | null {
    try {
      const fs = statfsSync(this.opts.dataDir);
      return Math.round((fs.bavail * fs.bsize) / 1048576);
    } catch { return null; }
  }
}

/** Parse helper for tests: utime+stime ticks from a /proc stat line. */
export function procStatTicks(stat: string): number {
  const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(after[11]) + Number(after[12]);
}
