import { spawn } from "node:child_process";

export interface RunResult { stdout: string; stderr: string; code: number; }
export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;

const defaultRun: Runner = (cmd, args) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args);
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ stdout, stderr, code: code ?? 0 }));
    p.on("error", () => resolve({ stdout, stderr, code: 1 }));
  });

// `card` may be a numeric index or an ALSA card NAME ("PCH") — amixer accepts
// both, and names are stable across boots while indices can swap probe order.
export interface AmixerOpts {
  run?: Runner; control?: string; card?: number | string;
  /** dB added on top of the fader (AirPlay's gain while it plays), capped at 0 dB. */
  boostDb?: number;
}

// The slider is a LOG FADER: UI 1-100 maps linearly onto VOLUME_MIN_DB..0 dB
// (UI 0 = raw 0 = silence). Loudness perception is linear in dB, so this puts
// the same perceived step on every slider notch, across the whole travel.
// Percent-based control could not do this here: raw % is linear in register
// steps and even amixer -M's mapped curve bunched all audible change into a
// sliver on the CS4208 (operator: "5 pixels around the 5% mark between
// silence and full volume"). The codec spans -63.5..0 dB; below ~-45 dB is
// effectively inaudible in a car/room, so that's the fader's bottom.
const VOLUME_MIN_DB = -45;

function uiToDb(ui: number, boostDb = 0): string {
  const clamped = Math.max(0, Math.min(100, Math.round(ui)));
  const db = Math.min(0, VOLUME_MIN_DB + (clamped * -VOLUME_MIN_DB) / 100 + boostDb);
  return `${db.toFixed(2)}dB`;
}

// "auto" (the default) targets whichever output is actually live: on the
// appliance's CS4208 the audio leaves the headphone jack, which Master does NOT
// govern — mute/volume on Master did nothing (operator: "mute does not work",
// 2026-09-26). Jack plugged -> "Headphone"; otherwise (or on a card with no
// jack-sense control) -> "Master". A card with no Master either (the Pi 4's
// bcm2835 Headphones card has a single control, PCM: -102.39..+4 dB, so the
// -45..0 dB fader fits) -> "PCM" (#376). Without this every volume and mute
// call on the Pi failed quietly against a Master that doesn't exist.
export const AUTO_CONTROL = "auto";
const FALLBACK_CONTROLS = ["Master", "PCM"];
// Jack-sense controls sit on the CARD interface (numid=23,iface=CARD on the
// CS4208): without iface=CARD, cget finds nothing and "auto" silently pinned
// Master — mute/volume never reached the jack (2026-09-27).
const JACK_CONTROL = "iface=CARD,name='Headphone Jack'";

export async function resolveControl(control: string | undefined, card: number | string, run: Runner = defaultRun): Promise<string> {
  if (control !== undefined && control !== AUTO_CONTROL) return control;
  try {
    const r = await run("amixer", ["-c", String(card), "cget", JACK_CONTROL]);
    if (r.code === 0 && /:\s*values=on\b/.test(r.stdout)) return "Headphone";
  } catch { /* no jack sense: fall through */ }
  for (const name of FALLBACK_CONTROLS) {
    try {
      const r = await run("amixer", ["-c", String(card), "sget", name]);
      if (r.code === 0) return name;
    } catch { /* try the next */ }
  }
  return "Master";
}

// Re-apply the saved volume/mute whenever the live output changes (jack
// plugged/unplugged). Returns a stop function.
export const JACK_POLL_MS = 5000;
export function watchOutput(
  opts: AmixerOpts,
  onChange: (control: string) => void,
  pollMs = JACK_POLL_MS,
): () => void {
  if (opts.control !== undefined && opts.control !== AUTO_CONTROL) return () => {};
  const card = opts.card ?? 0;
  let last: string | null = null;
  let busy = false;
  const t = setInterval(() => {
    if (busy) return;
    busy = true;
    void resolveControl(AUTO_CONTROL, card, opts.run ?? defaultRun).then((c) => {
      if (last !== null && c !== last) onChange(c);
      last = c;
    }).finally(() => { busy = false; });
  }, pollMs);
  t.unref?.();
  return () => clearInterval(t);
}

// Output routing on the appliance's CS4208. Master is a virtual master: every
// output DAC's gain is its own control + Master, and all three DACs (Headphone,
// Speaker, Bass Speaker) carry the same stream. Auto-Mute is disabled, so the
// codec never silences the speakers for the jack on its own. Hence:
// - Headphone carries the volume (jack plugged): Master pinned at 0 dB unmuted
//   so a stale Master cut can't stack on it (Master -27 + Headphone -26 dB =
//   -53 dB: silence, 2026-09-27), and the internal speakers muted so they
//   don't play alongside the jack.
// - Master carries the volume (jack unplugged): the internal speakers opened at
//   0 dB unmuted — they sat at 0/off, so an unplugged jack meant silence.
// Cards without these controls (a Pi) just fail the amixer call: never rejects.
async function routeOutput(control: string, card: number | string, run: Runner): Promise<void> {
  const c = String(card);
  const cmds: string[][] =
    control === "Headphone"
      ? [["-c", c, "--", "sset", "Master", "0dB", "unmute"],
         ["-c", c, "sset", "Speaker", "mute"],
         ["-c", c, "sset", "Bass Speaker", "mute"]]
      : control === "Master"
        ? [["-c", c, "--", "sset", "Speaker", "0dB", "unmute"],
           ["-c", c, "--", "sset", "Bass Speaker", "0dB", "unmute"]]
        : [];
  for (const args of cmds) {
    try {
      await run("amixer", args);
    } catch {
      /* control absent on this card -> nothing to route */
    }
  }
}

export async function setVolume(percent: number, opts: AmixerOpts = {}): Promise<void> {
  const run = opts.run ?? defaultRun;
  const card = opts.card ?? 0;
  const control = await resolveControl(opts.control, card, run);
  await routeOutput(control, card, run);
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  // Never reject: a non-zero exit (e.g. HDMI cards exposing no mixer control)
  // or a spawn error must degrade to a safe no-op, not crash the boot chain.
  //
  // UI 0 is true silence (raw 0%); everything else is the dB fader (uiToDb).
  // "--" stops amixer parsing the negative dB value as an option flag.
  const value = clamped === 0 ? "0%" : uiToDb(clamped, opts.boostDb);
  try {
    const result = await run("amixer", ["-c", String(card), "--", "sset", control, value]);
    if (result.code !== 0) return; // no mixer control available; swallow
  } catch {
    /* spawn/runner failure -> no-op */
  }
}

export async function setMuted(muted: boolean, opts: AmixerOpts = {}): Promise<void> {
  const run = opts.run ?? defaultRun;
  const card = opts.card ?? 0;
  const control = await resolveControl(opts.control, card, run);
  await routeOutput(control, card, run);
  try {
    const result = await run("amixer", ["-c", String(card), "sset", control, muted ? "mute" : "unmute"]);
    if (result.code !== 0) return; // no mixer control available; swallow
  } catch {
    /* spawn/runner failure -> no-op */
  }
}
