import { describe, it, expect, vi } from "vitest";
import { powerAction, SYSTEMCTL } from "../src/backend/power.js";

describe("powerAction (#378)", () => {
  it("stops the engines first, then runs the exact allowed command, and doesn't recover on success", async () => {
    const order: string[] = [];
    const run = vi.fn(async () => { order.push("run"); return { code: 0, stderr: "" }; });
    const recover = vi.fn();
    const ok = await powerAction("reboot", { stopEngines: async () => { order.push("stop"); }, run, recover, log: () => {} });
    expect(ok).toBe(true);
    expect(order).toEqual(["stop", "run"]);
    expect(run).toHaveBeenCalledWith("reboot");
    expect(recover).not.toHaveBeenCalled();
    expect(SYSTEMCTL).toBe("/usr/bin/systemctl");   // the sudoers drop-in names this path
  });

  it("a refused command is logged and brings the radio back, never leaving the scanner silent", async () => {
    const logs: string[] = [];
    const recover = vi.fn();
    const ok = await powerAction("poweroff", {
      stopEngines: async () => {},
      run: async () => ({ code: 1, stderr: "sudo: a password is required" }),
      recover, log: (m) => logs.push(m),
    });
    expect(ok).toBe(false);
    expect(recover).toHaveBeenCalledOnce();
    expect(logs.join("\n")).toMatch(/poweroff refused \(exit 1\): sudo: a password is required/);
  });

  it("an engine that fails to stop still lets the command run", async () => {
    const run = vi.fn(async () => ({ code: 0, stderr: "" }));
    await powerAction("reboot", { stopEngines: async () => { throw new Error("stuck"); }, run, recover: vi.fn(), log: () => {} });
    expect(run).toHaveBeenCalledOnce();
  });
});
