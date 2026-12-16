// The link-down shell is served from /usr/local/lib on the display laptop, not
// built by vite, so it carries its own copy of the wall tokens it uses. This
// pins that copy to tokens.css, and holds the shell to the wall's heat rules
// and to working with no network.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readProps } from "./cssTokens.js";

const SHELL_CSS = "scripts/display-client/shell/shell.css";
const SHARED = [
  "--kc-ground", "--kc-ink", "--kc-dim", "--kc-mute", "--kc-k-warning",
  "--kc-k-clock", "--kc-k-date",
  "--kc-k-down-title", "--kc-k-down-since", "--kc-k-down-body", "--kc-k-down-foot",
  "--kc-k-down-clock", "--kc-k-down-line", "--kc-k-down-small",
];

describe("display shell tokens", () => {
  const wall = readProps("src/frontend/tokens.css");
  const shell = readProps(SHELL_CSS);

  it.each(SHARED)("%s matches tokens.css", (name) => {
    expect(wall[name], `${name} missing from tokens.css`).toBeDefined();
    expect(shell[name]).toBe(wall[name]);
  });

  it("has the approved down-screen sizes", () => {
    expect(wall["--kc-k-down-title"]).toBe("6.5rem");
    expect(wall["--kc-k-down-since"]).toBe("2.125rem");
    expect(wall["--kc-k-down-body"]).toBe("1.625rem");
    expect(wall["--kc-k-down-foot"]).toBe("1.125rem");
  });

  it("has the approved settled-card sizes (C2)", () => {
    expect(wall["--kc-k-down-clock"]).toBe("7rem");
    expect(wall["--kc-k-down-line"]).toBe("2rem");
    expect(wall["--kc-k-down-small"]).toBe("1.375rem");
  });

  it("keeps tabular figures off the down-since sentence", () => {
    // In Schibsted Grotesk, tabular-nums also widens the comma, so
    // "7:12 PM, 14 minutes" rendered as "7:12 PM , 14 minutes" on the TV.
    const css = readFileSync(SHELL_CSS, "utf8");
    const block = css.match(/\.down__since\s*\{[^}]*\}/)?.[0] ?? "";
    expect(block).not.toBe("");
    expect(block).not.toMatch(/tabular-nums/);
  });

  it("sets the settled clock's colon in proportional figures", () => {
    const css = readFileSync(SHELL_CSS, "utf8");
    const block = css.match(/\.settled__colon\s*\{[^}]*\}/)?.[0] ?? "";
    expect(block).toMatch(/font-variant-numeric:\s*normal/);
  });

  it("fetches nothing from the network and never animates", () => {
    const css = readFileSync(SHELL_CSS, "utf8");
    expect(css).not.toMatch(/https?:\/\//);
    expect(css).not.toMatch(/backdrop-filter|animation|transition/);
  });
});
