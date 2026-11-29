import { describe, expect, it } from "vitest";
import { compassPoint, describeSun, normalizeDegrees, sunPosition } from "./sun";

describe("normalizeDegrees", () => {
  it("wraps into [0, 360)", () => {
    expect(normalizeDegrees(-90)).toBe(270);
    expect(normalizeDegrees(360)).toBe(0);
    expect(normalizeDegrees(725)).toBe(5);
  });
});

describe("compassPoint", () => {
  it("names the nearest of 16 points", () => {
    expect(compassPoint(0)).toBe("N");
    expect(compassPoint(359)).toBe("N");
    expect(compassPoint(90)).toBe("E");
    expect(compassPoint(187)).toBe("S");
    expect(compassPoint(247.5)).toBe("WSW");
  });
});

describe("describeSun", () => {
  it("rounds and labels a sun above the horizon", () => {
    expect(describeSun({ azimuthDeg: 187.4, altitudeDeg: 27.6 })).toBe(
      "Sun: 187° S, 28° up",
    );
  });

  it("never prints 360 degrees", () => {
    expect(describeSun({ azimuthDeg: 359.8, altitudeDeg: 10 })).toBe(
      "Sun: 0° N, 10° up",
    );
  });

  it("says the sun is down once its center is at or below the horizon, as shadows and routing do", () => {
    expect(describeSun({ azimuthDeg: 10, altitudeDeg: 0 })).toBe("Sun is down");
    expect(describeSun({ azimuthDeg: 10, altitudeDeg: -0.2 })).toBe("Sun is down");
    expect(describeSun({ azimuthDeg: 10, altitudeDeg: -20 })).toBe("Sun is down");
  });

  it("shows <1° up for a sun within a degree of the horizon", () => {
    expect(describeSun({ azimuthDeg: 250, altitudeDeg: 0.5 })).toBe(
      "Sun: 250° WSW, <1° up",
    );
    expect(describeSun({ azimuthDeg: 250, altitudeDeg: 0.01 })).toBe(
      "Sun: 250° WSW, <1° up",
    );
    expect(describeSun({ azimuthDeg: 250, altitudeDeg: 1 })).toBe(
      "Sun: 250° WSW, 1° up",
    );
  });
});

describe("sunPosition", () => {
  // NYC, 2025-11-28: solar noon (sun due south, about 27 degrees up) is not at
  // 12:00 EST (17:00 UTC). suncalc's `getTimes` gives solarNoon = 16:44:07 UTC.
  const lat = 40.7128;
  const lng = -74.006;

  it("is south and low at winter solar noon", () => {
    const sun = sunPosition(new Date("2025-11-28T16:50:00Z"), lat, lng);
    expect(sun.azimuthDeg).toBeGreaterThan(170);
    expect(sun.azimuthDeg).toBeLessThan(190);
    expect(sun.altitudeDeg).toBeGreaterThan(24);
    expect(sun.altitudeDeg).toBeLessThan(30);
  });

  it("is below the horizon at midnight", () => {
    const sun = sunPosition(new Date("2025-11-28T05:00:00Z"), lat, lng);
    expect(sun.altitudeDeg).toBeLessThan(0);
  });

  it("is in the east in the morning and the west in the afternoon", () => {
    const morning = sunPosition(new Date("2025-11-28T13:00:00Z"), lat, lng);
    const afternoon = sunPosition(new Date("2025-11-28T20:00:00Z"), lat, lng);
    expect(morning.azimuthDeg).toBeLessThan(180);
    expect(afternoon.azimuthDeg).toBeGreaterThan(180);
  });
});
