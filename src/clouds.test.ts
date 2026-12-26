import { describe, expect, it } from "vitest";
import { cloudCoverAt, describeClouds, isOvercast, OVERCAST_PERCENT, overcastThroughout } from "./clouds";

const HOUR_S = 3600;
const START_S = Date.UTC(2026, 5, 1, 12) / 1000;
const response = {
  hourly: { time: [START_S, START_S + HOUR_S, START_S + 2 * HOUR_S], cloud_cover: [10, 85, null] },
};

describe("cloudCoverAt", () => {
  it("picks the value of the hour containing the time", () => {
    expect(cloudCoverAt(response, (START_S + HOUR_S) * 1000 + 59 * 60_000)).toBe(85);
  });

  it("gives null outside the response or for a missing value", () => {
    expect(cloudCoverAt(response, (START_S - 1) * 1000)).toBeNull();
    expect(cloudCoverAt(response, (START_S + 3 * HOUR_S) * 1000)).toBeNull();
    expect(cloudCoverAt(response, (START_S + 2 * HOUR_S) * 1000)).toBeNull();
  });
});

describe("overcastThroughout", () => {
  const cloudy = (cover: Array<number | null>) => ({ hourly: { ...response.hourly, cloud_cover: cover } });
  const from = START_S * 1000 + 30 * 60_000;

  it("needs every hour that the window touches to be overcast", () => {
    expect(overcastThroughout(cloudy([90, 85, 10]), from, from + 60 * 60_000)).toBe(true);
    expect(overcastThroughout(cloudy([90, 85, 10]), from, from + 90 * 60_000)).toBe(false);
    expect(overcastThroughout(cloudy([10, 85, 90]), from, from + 60 * 60_000)).toBe(false);
  });

  it("is false without a forecast", () => {
    expect(overcastThroughout(cloudy([90, null, 90]), from, from + 60 * 60_000)).toBe(false);
    expect(overcastThroughout(cloudy([90, 90, 90]), from, from + 5 * 60 * 60_000)).toBe(false);
  });
});

describe("overcast threshold", () => {
  it("starts at the threshold", () => {
    expect(isOvercast(OVERCAST_PERCENT - 1)).toBe(false);
    expect(isOvercast(OVERCAST_PERCENT)).toBe(true);
  });

  it("adds the note only when overcast", () => {
    expect(describeClouds(40)).toBe("Clouds 40%");
    expect(describeClouds(85)).toBe("Clouds 85% · sun and shade barely differ");
  });
});
