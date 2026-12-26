import { describe, expect, it } from "vitest";
import { createPedometer } from "./pedometer";

/** A phone sampled 60 times a second, with `shake` giving the acceleration on top of gravity. */
function carried(shake: (seconds: number) => number, seconds = 40): boolean | null {
  const pedometer = createPedometer();
  for (let t = 0; t <= seconds; t += 1 / 60) {
    pedometer.sample(9.81 + shake(t), 1e12 + t * 1000);
  }
  return pedometer.walked(1e12 + 5000, 1e12 + seconds * 1000);
}

const stride = (perSecond: number, size: number) => (t: number): number => size * Math.sin(2 * Math.PI * perSecond * t);

describe("pedometer", () => {
  it("knows slow and brisk walking, in the hand or a pocket", () => {
    expect(carried(stride(1.5, 1.8))).toBe(true);
    expect(carried(stride(1.9, 2.5))).toBe(true);
    expect(carried((t) => stride(2.2, 4)(t) + stride(9, 1)(t))).toBe(true);
  });

  it("doesn't count standing, running, a ride's rumble, or a stop on the way", () => {
    expect(carried(() => 0)).toBe(false);
    expect(carried(stride(2.9, 9))).toBe(false);
    expect(carried(stride(14, 1.5))).toBe(false);
    expect(carried((t) => (t > 18 && t < 24 ? 0 : stride(1.8, 2.5)(t)))).toBe(false);
    // A bump every few seconds.
    expect(carried((t) => (t % 4 < 0.3 ? 5 : 0))).toBe(false);
  });

  it("allows for the location's clock being ahead", () => {
    const pedometer = createPedometer();
    for (let t = 0; t <= 60; t += 1 / 60) {
      pedometer.sample(9.81 + stride(1.8, 2.5)(t), t * 1000);
    }
    expect(pedometer.walked(33_000, 63_000)).toBe(true);
    expect(pedometer.walked(45_000, 75_000)).toBeNull();
  });

  it("doesn't say without an accelerometer, or after it went quiet", () => {
    expect(createPedometer().walked(0, 30_000)).toBeNull();
    const pedometer = createPedometer();
    pedometer.sample(9.8, 1000);
    pedometer.sample(9.8, 1020);
    expect(pedometer.walked(1000, 31_000)).toBeNull();
    // It started partway.
    expect(pedometer.walked(0, 1020)).toBeNull();
  });
});
