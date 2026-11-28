import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatDepartureLabel,
  fromInputValue,
  getDepartureDate,
  getDepartureMs,
  onDepartureChange,
  setDepartureMs,
  toInputValue,
} from "./departure";

afterEach(() => {
  setDepartureMs(null);
  vi.useRealTimers();
});

describe("input values", () => {
  it("round-trips a local time", () => {
    const ms = new Date(2026, 10, 28, 15, 5).getTime();
    expect(toInputValue(ms)).toBe("2026-11-28T15:05");
    expect(fromInputValue("2026-11-28T15:05")).toBe(ms);
  });

  it("rejects empty and invalid values", () => {
    expect(fromInputValue("")).toBeNull();
    expect(fromInputValue("nonsense")).toBeNull();
    expect(fromInputValue("2026-02-31T10:00")).toBeNull();
    expect(fromInputValue("2026-11-28T25:00")).toBeNull();
  });
});

describe("departure state", () => {
  it("is now until set, and notifies only on change", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 28, 12, 0));
    const listener = vi.fn();
    const stop = onDepartureChange(listener);
    expect(getDepartureMs()).toBeNull();
    expect(getDepartureDate().getTime()).toBe(Date.now());
    const later = new Date(2026, 10, 29, 9, 0).getTime();
    setDepartureMs(later);
    setDepartureMs(later);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getDepartureDate().getTime()).toBe(later);
    setDepartureMs(null);
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    setDepartureMs(later);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("formatDepartureLabel", () => {
  const now = new Date(2026, 10, 28, 12, 0).getTime();

  it("shows weekday and time within 6 days", () => {
    const label = formatDepartureLabel(new Date(2026, 10, 28, 15, 5).getTime(), now);
    expect(label).toMatch(/^Sat,? 3:05\s?PM$/i);
  });

  it("adds the month and day beyond 6 days", () => {
    const label = formatDepartureLabel(new Date(2026, 11, 10, 9, 30).getTime(), now);
    expect(label).toContain("Dec");
    expect(label).toContain("10");
  });
});
