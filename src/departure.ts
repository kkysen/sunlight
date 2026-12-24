/**
 * The app-wide departure time: either "now" (null, so it keeps moving) or a fixed time.
 * The sun panel, the shadows, and the routes all read it.
 */

let fixedMs: number | null = null;
const listeners = new Set<() => void>();

/** The fixed departure time in epoch milliseconds, or null for now. */
export function getDepartureMs(): number | null {
  return fixedMs;
}

/** The time everything should describe: the fixed departure time, or the current time. */
export function getDepartureDate(): Date {
  return new Date(fixedMs ?? Date.now());
}

/** Set a fixed departure time, or null for now. Listeners run only when it changes. */
export function setDepartureMs(ms: number | null): void {
  if (ms === fixedMs) {
    return;
  }
  fixedMs = ms;
  for (const listener of [...listeners]) {
    listener();
  }
}

/** Run `listener` whenever the departure time changes; returns a function that stops it. */
export function onDepartureChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A visitor planning a walk from another time zone should still see New York daylight hours. */
export const NYC_ZONE = "America/New_York";
const localTime = new Intl.DateTimeFormat("en-US", {
  timeZone: NYC_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
});
const clock = new Intl.DateTimeFormat("en-US", { timeZone: NYC_ZONE, hour: "numeric", minute: "2-digit" });

export function formatClock(ms: number): string {
  return lowercaseMeridiem(clock.format(ms));
}

/** A `datetime-local` input value ("2026-11-28T15:05") in New York. */
export function toInputValue(ms: number): string {
  const parts = Object.fromEntries(localTime.formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${parts.year?.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** Resolve the offset at the chosen time, including the two days when New York changes clocks. */
export function fromInputValue(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    return null;
  }
  const wallTime = Date.parse(`${value}Z`);
  if (!Number.isFinite(wallTime)) {
    return null;
  }
  let ms = wallTime;
  for (let i = 0; i < 2; i++) {
    ms += wallTime - Date.parse(`${toInputValue(ms)}Z`);
  }
  // The missing hour in March and normalized dates such as February 31 don't round-trip.
  return toInputValue(ms) === value ? ms : null;
}

const MS_PER_DAY = 86_400_000;

/** The scrubber measures elapsed minutes between midnights, even on 23- and 25-hour days. */
export function dayBounds(ms: number): { start: number; end: number } {
  const midnight = (instant: number): number => {
    const start = fromInputValue(`${toInputValue(instant).slice(0, 10)}T00:00`);
    if (start === null) {
      throw new Error("Invalid date");
    }
    return start;
  };
  const start = midnight(ms);
  return { start, end: midnight(start + 1.5 * MS_PER_DAY) };
}

/** The "Leave" input's `step` (300 s), in milliseconds. */
export const INPUT_STEP_MS = 300_000;

/**
 * A time rounded up to the "Leave" input's 5-minute grid, never earlier than `ms`.
 * A `datetime-local` with `step=300` counts steps from midnight and flags other values as a mismatch,
 * so a window planned from "now" would otherwise offer a "Use" time the input rejects.
 */
export function ceilToInputStep(ms: number): number {
  return Math.ceil(ms / INPUT_STEP_MS) * INPUT_STEP_MS;
}

/** "3:05 PM" as "3:05 pm", the form used everywhere in the app (ICU may use a narrow no-break space before it). */
export function lowercaseMeridiem(text: string): string {
  return text.replace(/\s?([AP])M$/, (_, letter: string) => ` ${letter.toLowerCase()}m`);
}

/**
 * A short New York label for a fixed time, e.g. "Sat 3:05 pm",
 * with the month and day added when it's more than 6 days from `now`.
 */
export function formatDepartureLabel(ms: number, now: number = Date.now()): string {
  const far = Math.abs(ms - now) > 6 * MS_PER_DAY;
  return lowercaseMeridiem(new Intl.DateTimeFormat("en-US", {
    timeZone: NYC_ZONE,
    weekday: "short",
    ...(far ? { month: "short", day: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms)));
}
