import { describe, expect, it } from "vitest";
import { areaKm2, isShadowCancel, isShadowRequest, isShadowResponse, shadowDetail } from "./shadowProtocol";

describe("shadow worker messages", () => {
  it("recognize cancellation separately from a new view", () => {
    expect(isShadowCancel({ type: "cancel" })).toBe(true);
    expect(isShadowRequest({ type: "cancel" })).toBe(false);
    expect(isShadowCancel({ type: "shadow" })).toBe(false);
    expect(isShadowCancel(null)).toBe(false);
  });

  it("accept well-formed requests only", () => {
    const area = { west: -74, south: 40.7, east: -73.9, north: 40.8 };
    const sun = { azimuthDeg: 180, altitudeDeg: 30 };
    const detail = { terrain: true, trees: false };
    expect(isShadowRequest({ id: 1, area, sun, dateMs: 0, detail })).toBe(true);
    expect(isShadowRequest({ id: 1, area, sun, dateMs: 0 })).toBe(false);
    expect(isShadowRequest({ id: 1, area, sun, dateMs: 0, detail: { terrain: true } })).toBe(false);
    expect(isShadowRequest({ id: 1, area, sun, detail })).toBe(false);
    expect(isShadowRequest({ id: 1, area: { ...area, north: Number.NaN }, sun, dateMs: 0, detail })).toBe(false);
    expect(isShadowRequest({ id: "1", area, sun, dateMs: 0, detail })).toBe(false);
    expect(isShadowRequest({ id: 1, area })).toBe(false);
    expect(isShadowRequest(null)).toBe(false);
  });

  it("accept each response type", () => {
    const mesh = {
      refLng: -74, refLat: 40.7, positions: new Float32Array(6), indices: new Uint32Array(3),
      ranges: [{ shade: 1, start: 0, count: 3, roofs: true, replaces: false }],
    };
    const shadow = { type: "shadow", id: 2, mesh, buildings: 0, treeCount: 1, failedTiles: 0, ms: 1 };
    expect(isShadowResponse(shadow)).toBe(true);
    expect(isShadowResponse({ ...shadow, mesh: { ...mesh, positions: [] } })).toBe(false);
    expect(isShadowResponse({ ...shadow, mesh: { ...mesh, ranges: [{ shade: 1 }] } })).toBe(false);
    expect(isShadowResponse({ type: "unavailable", id: 2, reason: "404" })).toBe(true);
    expect(isShadowResponse({ type: "error", id: 2, message: "boom" })).toBe(true);
    expect(isShadowResponse({ type: "shadow", id: 2 })).toBe(false);
    expect(isShadowResponse({ type: "other", id: 2 })).toBe(false);
  });
});

describe("shadowDetail", () => {
  it("leaves out hills, then trees, then everything, as the view widens", () => {
    /** A square around Midtown, `km` on a side. */
    const square = (km: number): { west: number; south: number; east: number; north: number } => {
      const lat = km / 2 / 111.195;
      const lng = lat / Math.cos((40.75 * Math.PI) / 180);
      return { west: -73.98 - lng, south: 40.75 - lat, east: -73.98 + lng, north: 40.75 + lat };
    };
    expect(areaKm2(square(2))).toBeCloseTo(4, 3);
    expect(shadowDetail(square(1.5))).toEqual({ terrain: true, trees: true });
    expect(shadowDetail(square(4))).toEqual({ terrain: false, trees: true });
    expect(shadowDetail(square(10))).toEqual({ terrain: false, trees: false });
    expect(shadowDetail(square(20))).toBeNull();
  });
});
