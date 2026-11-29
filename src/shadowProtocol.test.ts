import { describe, expect, it } from "vitest";
import { isShadowRequest, isShadowResponse } from "./shadowProtocol";

describe("shadow worker messages", () => {
  it("accept well-formed requests only", () => {
    const area = { west: -74, south: 40.7, east: -73.9, north: 40.8 };
    const sun = { azimuthDeg: 180, altitudeDeg: 30 };
    expect(isShadowRequest({ id: 1, area, sun, dateMs: 0 })).toBe(true);
    expect(isShadowRequest({ id: 1, area, sun })).toBe(false);
    expect(isShadowRequest({ id: 1, area: { ...area, north: Number.NaN }, sun, dateMs: 0 })).toBe(false);
    expect(isShadowRequest({ id: "1", area, sun, dateMs: 0 })).toBe(false);
    expect(isShadowRequest({ id: 1, area })).toBe(false);
    expect(isShadowRequest(null)).toBe(false);
  });

  it("accept each response type", () => {
    expect(isShadowResponse({
      type: "shadow", id: 2, polygons: [], trees: [{ opacity: 0.5, polygons: [] }], buildings: 0, treeCount: 1,
      failedTiles: 0, ms: 1,
    })).toBe(true);
    expect(isShadowResponse({
      type: "shadow", id: 2, polygons: [], trees: [{ polygons: [] }], buildings: 0, treeCount: 1,
      failedTiles: 0, ms: 1,
    })).toBe(false);
    expect(isShadowResponse({ type: "tooMany", id: 2, buildings: 4000 })).toBe(true);
    expect(isShadowResponse({ type: "unavailable", id: 2, reason: "404" })).toBe(true);
    expect(isShadowResponse({ type: "error", id: 2, message: "boom" })).toBe(true);
    expect(isShadowResponse({ type: "shadow", id: 2, polygons: [] })).toBe(false);
    expect(isShadowResponse({ type: "other", id: 2 })).toBe(false);
  });
});
