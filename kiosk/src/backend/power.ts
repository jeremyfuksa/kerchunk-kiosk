// Whole-machine power from the admin (#378). The backend runs as the locked-down
// `kerchunk` user on the Pi; setup-kiosk-pi.sh grants it exactly these two
// commands through /etc/sudoers.d/kerchunk-power, and nothing else.
import { execFile } from "node:child_process";

export type PowerAction = "reboot" | "poweroff";

/** The exact command the sudoers drop-in allows. Keep the two in step. */
export const SYSTEMCTL = "/usr/bin/systemctl";

export interface PowerDeps {
  /** Stop the radio helpers first, so the SDRs and the sound card are released cleanly. */
  stopEngines: () => Promise<unknown>;
  /** Runs `sudo -n /usr/bin/systemctl <action>`; resolves its exit code (non-zero on spawn failure). */
  run?: (action: PowerAction) => Promise<{ code: number; stderr: string }>;
  /** A refused command: the engines are already stopped, so bring the backend back. */
  recover: () => void;
  log?: (msg: string) => void;
}

const defaultRun = (action: PowerAction): Promise<{ code: number; stderr: string }> =>
  new Promise((resolve) => {
    // -n: never prompt. Without the drop-in, sudo refuses at once (exit 1).
    execFile("sudo", ["-n", SYSTEMCTL, action], { timeout: 30_000 }, (err, _out, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stderr: String(stderr).trim() });
    });
  });

/**
 * Stop the engines, then ask systemd to reboot or power off. systemctl returns
 * once the job is queued, so success means the machine is going down. Anything
 * else is a refusal: it is logged and the backend recovered, never left up with
 * the scanner silent (the old detached spawn ignored the result).
 */
export async function powerAction(action: PowerAction, deps: PowerDeps): Promise<boolean> {
  const log = deps.log ?? ((m) => console.error(m));
  await deps.stopEngines().catch((e: unknown) => log(`[power] stopping engines: ${(e as Error).message}`));
  const { code, stderr } = await (deps.run ?? defaultRun)(action);
  if (code === 0) {
    log(`[power] ${action} accepted`);
    return true;
  }
  log(`[power] ${action} refused (exit ${code})${stderr ? `: ${stderr}` : ""}; restarting the backend to bring the radio back`);
  deps.recover();
  return false;
}
