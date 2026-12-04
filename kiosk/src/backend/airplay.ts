// AirPlay receiver: shairport-sync as a child of the backend, sharing the scanner's sound card.
//
// The card is exclusive (no dmix), so the two take turns. shairport-sync's play hooks call back
// into this server: on play the scanner helper closes the card (WidebandEngine.setSpeakerReleased)
// before shairport-sync opens it, and on stop the helper takes it back. Nothing restarts; the
// scanner keeps demodulating, logging and drawing the map while the phone plays.
//
// Weather wins: setBlocked(true) (weather mode, a SAME break-in included) stops shairport-sync,
// which closes the card, and hands the card back to the scanner so NWR is heard. Unblocking
// starts the receiver again.
import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { constants as fsc, existsSync, openSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { MetaParser, TrackState, type AirplayTrack } from "./airplayMeta.js";

export interface AirplayConfig {
  enabled: boolean;
  name: string;
  niceness: number;
  /** dB from the phone's slider at max to its minimum (shairport-sync volume_range_db). */
  volumeRangeDb: number;
  /** dB the card's volume control is raised by while AirPlay plays. */
  gainDb: number;
}

export interface AirplayStatus {
  enabled: boolean;
  name: string;
  running: boolean;
  playing: boolean;
  /** Weather mode has the speaker: the receiver is stopped until it ends. */
  blocked: boolean;
  /** What the phone is playing, while it plays (null = nothing, or the phone sent no metadata). */
  track: AirplayTrack | null;
}

type Spawn = (cmd: string, args: readonly string[], opts: SpawnOptions) => ChildProcess;

export interface AirplayOptions {
  /** This server's port, for shairport-sync's play hooks. */
  port: number;
  /** Where shairport-sync's generated config is written (beside config.json). */
  confDir: string;
  /** Hand the card to AirPlay (true) or back to the scanner (false). */
  releaseSpeaker: (released: boolean) => Promise<void>;
  /** AirPlay started, stopped or changed track: the wall should look again. */
  onChange?: () => void;
  /** Opens shairport-sync's metadata pipe for reading (tests pass a stream). null = no metadata. */
  openMetadata?: (path: string) => Readable | null;
  spawn?: Spawn;
  binary?: string;
  curl?: string;
  log?: (msg: string) => void;
}

const DEFAULT_CONFIG: AirplayConfig = { enabled: false, name: "Kerchunk", niceness: 19, volumeRangeDb: 30, gainDb: 8 };

// Restart backoff after shairport-sync dies on its own.
const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 60_000;
// How long a stop waits for shairport-sync to exit (and close the card) before SIGKILL.
const KILL_GRACE_MS = 3_000;

/** Makes the metadata FIFO if needed and opens it read-write, so it never sees EOF between
 *  sessions, and non-blocking, so reading it never ties up a libuv thread. */
export function openFifo(path: string): Readable | null {
  try {
    if (existsSync(path) && !statSync(path).isFIFO()) unlinkSync(path);
    if (!existsSync(path)) execFileSync("mkfifo", ["-m", "600", path]);
    const fd = openSync(path, fsc.O_RDWR | fsc.O_NONBLOCK);
    return new Socket({ fd, readable: true, writable: false });
  } catch {
    return null;
  }
}

/** shairport-sync's config. Hooks run without a shell, so the commands carry no quoting. */
export function shairportConf(cfg: AirplayConfig, sink: string, port: number, curl = "/usr/bin/curl", metadataPipe?: string): string {
  const hook = (what: string) => `${curl} -sf -m 5 -X POST http://127.0.0.1:${port}/api/airplay/${what}`;
  return `// Written by kerchunk-kiosk (src/backend/airplay.ts); edits are overwritten.
general = {
  name = "${cfg.name}";
  output_backend = "alsa";
  volume_range_db = ${cfg.volumeRangeDb};
};
sessioncontrol = {
  run_this_before_play_begins = "${hook("play")}";
  run_this_after_play_ends = "${hook("stop")}";
  wait_for_completion = "yes";
  allow_session_interruption = "yes";
  session_timeout = 20;
};
alsa = {
  output_device = "${sink}";
};
${metadataPipe ? `metadata = {
  enabled = "yes";
  include_cover_art = "yes";
  pipe_name = "${metadataPipe}";
  pipe_timeout = 5000;
};
` : ""}`;
}

export class AirplayReceiver {
  private cfg: AirplayConfig = DEFAULT_CONFIG;
  private sink = "";
  private child: ChildProcess | null = null;
  private exited: Promise<void> = Promise.resolve();
  private playing = false;
  private blocked = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartDelay = RESTART_MIN_MS;
  private readonly spawn: Spawn;
  private readonly log: (msg: string) => void;
  private readonly meta = new TrackState();
  private metaStream: Readable | null = null;

  constructor(private readonly opts: AirplayOptions) {
    this.spawn = opts.spawn ?? nodeSpawn;
    this.log = opts.log ?? ((m) => console.log(m));
  }

  status(): AirplayStatus {
    return {
      enabled: this.cfg.enabled, name: this.cfg.name, running: this.child !== null, playing: this.playing, blocked: this.blocked,
      track: this.playing ? this.meta.track() : null,
    };
  }

  /** The current cover art, while the phone plays. */
  art(): { bytes: Buffer; type: string } | null {
    return this.playing ? this.meta.art() : null;
  }

  /** The gain the card's volume control carries right now: gainDb while AirPlay plays, else 0.
   *  Already settled when releaseSpeaker runs, so it can set the volume from this. */
  volumeBoostDb(): number {
    return this.playing ? this.cfg.gainDb : 0;
  }

  /** The phone is playing: the card stays unmuted whatever the scanner's mute
   *  says (config.audio.muted is the scanner's), and the saved mute comes back
   *  when the card returns to the scanner. Settled when releaseSpeaker runs. */
  overridesMute(): boolean {
    return this.playing;
  }

  /** Apply config (boot and every config save). Restarts the receiver only when its settings changed. */
  async apply(cfg: AirplayConfig | undefined, sink: string): Promise<void> {
    const next = { ...DEFAULT_CONFIG, ...cfg };
    const changed = JSON.stringify(next) !== JSON.stringify(this.cfg) || sink !== this.sink;
    this.cfg = next;
    this.sink = sink;
    if (!changed && (this.child !== null) === this.shouldRun()) return;
    await this.stopChild();
    if (this.shouldRun()) this.startChild();
  }

  /** Weather mode on/off. Blocking stops the receiver and gives the scanner the card. */
  async setBlocked(blocked: boolean): Promise<void> {
    if (blocked === this.blocked) return;
    this.blocked = blocked;
    if (blocked) await this.stopChild();
    else if (this.shouldRun()) this.startChild();
  }

  /** shairport-sync's before-play hook. false = refused (weather mode, or not running). */
  async onPlay(): Promise<boolean> {
    if (!this.child || this.blocked) return false;
    this.playing = true;
    await this.opts.releaseSpeaker(true);
    this.changed();
    return true;
  }

  /** shairport-sync's after-play hook. */
  async onStop(): Promise<void> {
    if (!this.playing) return;
    this.playing = false;
    this.meta.clear();
    await this.opts.releaseSpeaker(false);
    this.changed();
  }

  private changed(): void {
    try { this.opts.onChange?.(); } catch { /* a listener's problem, not the receiver's */ }
  }

  private readMetadata(path: string): void {
    if (this.metaStream) return;
    const stream = (this.opts.openMetadata ?? openFifo)(path);
    if (!stream) { this.log(`[airplay] no track info: cannot open ${path}`); return; }
    this.metaStream = stream;
    const parser = new MetaParser();
    stream.setEncoding("latin1");
    stream.on("data", (chunk: string) => {
      let changed = false;
      for (const item of parser.push(chunk)) changed = this.meta.apply(item) || changed;
      if (changed && this.playing) this.changed();
    });
    stream.on("error", (e) => this.log(`[airplay] metadata pipe: ${e.message}`));
  }

  private closeMetadata(): void {
    this.metaStream?.destroy();
    this.metaStream = null;
    this.meta.clear();
  }

  async close(): Promise<void> {
    this.cfg = { ...this.cfg, enabled: false };
    await this.stopChild();
    this.closeMetadata();
  }

  private shouldRun(): boolean {
    return this.cfg.enabled && !this.blocked;
  }

  private startChild(): void {
    this.clearRestart();
    const conf = join(this.opts.confDir, "shairport-sync.conf");
    const pipe = join(this.opts.confDir, "shairport-metadata.pipe");
    this.readMetadata(pipe);
    try {
      writeFileSync(conf, shairportConf(this.cfg, this.sink, this.opts.port, this.opts.curl, this.metaStream ? pipe : undefined));
    } catch (e) {
      this.log(`[airplay] cannot write ${conf}: ${(e as Error).message}`);
      return;
    }
    const child = this.spawn("nice", ["-n", String(this.cfg.niceness), this.opts.binary ?? "shairport-sync", "-c", conf], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.child = child;
    this.log(`[airplay] receiver "${this.cfg.name}" started`);
    if (child.stderr) {
      const err = createInterface({ input: child.stderr });
      err.on("line", (l) => { if (l.trim()) this.log(`[airplay] ${l.trim()}`); });
      err.on("error", () => {});
    }
    const startedAt = Date.now();
    this.exited = new Promise<void>((resolve) => {
      child.on("error", (e) => { this.log(`[airplay] spawn failed: ${e.message}`); });
      child.on("close", (code, signal) => {
        resolve();
        if (this.child !== child) return;   // stopped on purpose
        this.child = null;
        this.log(`[airplay] receiver exited (${signal ?? `code ${code}`})`);
        // It can't play any more: give the scanner its card back.
        void this.onStop().catch(() => {});
        if (!this.shouldRun()) return;
        if (Date.now() - startedAt > RESTART_MAX_MS) this.restartDelay = RESTART_MIN_MS;
        this.restartTimer = setTimeout(() => { this.restartTimer = null; if (this.shouldRun() && !this.child) this.startChild(); }, this.restartDelay);
        this.restartTimer.unref?.();
        this.restartDelay = Math.min(RESTART_MAX_MS, this.restartDelay * 2);
      });
    });
  }

  private async stopChild(): Promise<void> {
    this.clearRestart();
    const child = this.child;
    if (child) {
      this.child = null;
      const exited = this.exited;
      child.kill("SIGTERM");
      const t = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      t.unref?.();
      await exited;
      clearTimeout(t);
      this.log("[airplay] receiver stopped");
    }
    // shairport-sync has let go of the card (it exited): the scanner takes it back.
    await this.onStop();
  }

  private clearRestart(): void {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
  }
}
