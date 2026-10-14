import { describe, it, expect } from "vitest";
import { STRIKE_FS } from "../src/frontend/map/glassShaders.js";
import { MAX_STRIKES } from "../src/frontend/map/lightningState.js";

describe("STRIKE_FS", () => {
  it("uniform array and loop bound match MAX_STRIKES", () => {
    expect(STRIKE_FS).toContain(`uniform vec4 uStrike[${MAX_STRIKES}]`);
    expect(STRIKE_FS).toContain(`i < ${MAX_STRIKES}`);
  });
  it("uses the spec's cool-white core and periwinkle halo", () => {
    expect(STRIKE_FS).toContain("vec3(0.92, 0.94, 1.0)");
    expect(STRIKE_FS).toContain("vec3(0.72, 0.78, 1.0)");
  });
});
