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

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** A `datetime-local` input value ("2026-11-28T15:05") for a time, in the local time zone. */
export function toInputValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Epoch milliseconds for a `datetime-local` value in the local time zone, or null if empty or invalid. */
export function fromInputValue(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (match === null) {
    return null;
  }
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(match[i]));
  const date = new Date(year ?? 0, (month ?? 0) - 1, day ?? 0, hour, minute);
  const valid = date.getFullYear() === year && date.getMonth() === (month ?? 0) - 1 && date.getDate() === day
    && date.getHours() === hour && date.getMinutes() === minute;
  return valid ? date.getTime() : null;
}

const MS_PER_DAY = 86_400_000;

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
 * A short local label for a fixed time, e.g. "Sat 3:05 pm",
 * with the month and day added when it's more than 6 days from `now`.
 */
export function formatDepartureLabel(ms: number, now: number = Date.now()): string {
  const far = Math.abs(ms - now) > 6 * MS_PER_DAY;
  return lowercaseMeridiem(new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    ...(far ? { month: "short", day: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms)));
}
