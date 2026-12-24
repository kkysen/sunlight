import { describe, expect, it } from "vitest";
import { coversView } from "./shadowLayer";
import type { ShadowRequest } from "./shadowProtocol";

const mesh: ShadowRequest = {
  id: 1,
  dateMs: Date.parse("2026-05-01T14:30Z"),
  sun: { azimuthDeg: 140, altitudeDeg: 35 },
  area: { west: -74, east: -73.988, south: 40.75, north: 40.762 },
  detail: { trees: true, terrain: false },
};
const view = { west: -73.999, east: -73.989, south: 40.751, north: 40.761 };

describe("reusing shadows", () => {
  const { detail, dateMs } = mesh;

  it("covers a pan within its margin, including the last pixel", () => {
    expect(coversView(mesh, view, dateMs + 59_999, detail)).toBe(true);
    expect(coversView(mesh, { ...view, west: mesh.area.west }, dateMs, detail)).toBe(true);
    expect(coversView(mesh, { ...view, north: mesh.area.north + 0.00001 }, dateMs, detail)).toBe(false);
  });

  it("refreshes at a new minute, at another detail level, and on a large zoom", () => {
    expect(coversView(mesh, view, dateMs + 60_000, detail)).toBe(false);
    expect(coversView(mesh, view, dateMs, { ...detail, terrain: true })).toBe(false);
    expect(coversView(mesh, view, dateMs, { ...detail, trees: false })).toBe(false);
    expect(coversView(mesh, { ...view, west: -73.99 }, dateMs, detail)).toBe(false);
  });
});
