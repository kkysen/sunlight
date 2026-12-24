import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ceilToInputStep,
  dayBounds,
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
  it("round-trips a New York time independently of the device time zone", () => {
    const ms = Date.parse("2026-11-28T15:05:00-05:00");
    expect(toInputValue(ms)).toBe("2026-11-28T15:05");
    expect(fromInputValue("2026-11-28T15:05")).toBe(ms);
  });

  it("uses elapsed daylight-saving days and rejects the spring gap", () => {
    const march = dayBounds(Date.parse("2026-03-08T12:00:00Z"));
    const november = dayBounds(Date.parse("2026-11-01T12:00:00Z"));
    expect(march.end - march.start).toBe(23 * 3_600_000);
    expect(november.end - november.start).toBe(25 * 3_600_000);
    expect(fromInputValue("2026-03-08T02:15")).toBeNull();
    expect(fromInputValue("2026-03-08T03:15")).toBe(Date.parse("2026-03-08T07:15Z"));
    expect(fromInputValue("2026-11-01T01:15")).toBe(Date.parse("2026-11-01T05:15Z"));
    expect(fromInputValue("2026-11-01T02:15")).toBe(Date.parse("2026-11-01T07:15Z"));
  });

  it("rejects empty and invalid values", () => {
    expect(fromInputValue("")).toBeNull();
    expect(fromInputValue("nonsense")).toBeNull();
    expect(fromInputValue("2026-02-31T10:00")).toBeNull();
    expect(fromInputValue("2026-11-28T25:00")).toBeNull();
  });

  it("survives a partly typed year", () => {
    const ms = fromInputValue("0202-05-01T10:00");
    expect(ms).not.toBeNull();
    expect(toInputValue(ms ?? 0)).toBe("0202-05-01T10:00");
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
  const now = Date.parse("2026-11-28T12:00:00-05:00");

  it("shows weekday and time within 6 days", () => {
    const label = formatDepartureLabel(Date.parse("2026-11-28T15:05:00-05:00"), now);
    expect(label).toBe("Sat 3:05 pm");
  });

  it("adds the month and day beyond 6 days", () => {
    const label = formatDepartureLabel(Date.parse("2026-12-10T09:30:00-05:00"), now);
    expect(label).toBe("Thu, Dec 10, 9:30 am");
  });
});
