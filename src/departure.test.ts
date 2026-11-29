import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ceilToInputStep,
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

describe("ceilToInputStep", () => {
  it("rounds up to the 5-minute grid", () => {
    const at = (m: number, sec: number): number => new Date(2026, 10, 28, 15, m, sec, 123).getTime();
    expect(ceilToInputStep(at(7, 42))).toBe(new Date(2026, 10, 28, 15, 10).getTime());
    expect(ceilToInputStep(at(10, 0)) - at(10, 0)).toBe(299_877);
    const onGrid = new Date(2026, 10, 28, 15, 10).getTime();
    expect(ceilToInputStep(onGrid)).toBe(onGrid);
  });
});

describe("formatDepartureLabel", () => {
  const now = new Date(2026, 10, 28, 12, 0).getTime();

  it("shows weekday and time within 6 days", () => {
    const label = formatDepartureLabel(new Date(2026, 10, 28, 15, 5).getTime(), now);
    expect(label).toBe("Sat 3:05 pm");
  });

  it("adds the month and day beyond 6 days", () => {
    const label = formatDepartureLabel(new Date(2026, 11, 10, 9, 30).getTime(), now);
    expect(label).toBe("Thu, Dec 10, 9:30 am");
  });
});
