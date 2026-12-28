/**
 * The visitor's own walking speed, learned from their location while the app is open and following it,
 * and only while the phone's accelerometer feels them walk (`src/pedometer.ts`), where it has one to ask.
 * Only two totals are kept, on this device: no places or times.
 */
import { pedometer } from "./pedometer";
import { WALK_SPEED_MPS } from "./route";

/** Not `sunlight-walking-speed`, whose totals had some standing in them. */
const SPEED_KEY = "sunlight-walked";

/** Until there's a few minutes of walking, the usual speed counts as this many seconds of it. */
const PRIOR_S = 300;
/** Older walking fades once there's this much, so the speed follows the visitor's. */
const MEMORY_S = 2 * 3600;
/** Walking is measured over stretches this long, in seconds, so the location's jitter matters little. */
const STRETCH_S = 30;
/** Fixes farther apart than this, in seconds, don't make one stretch. */
const MAX_GAP_S = 15;
/** Fixes less exact than this, in meters, aren't used. */
const MAX_ACCURACY_M = 25;
/** Slower is standing around or strolling, and faster is running or riding. */
const MIN_MPS = 0.8;
/** One fix this slow means a stop, such as at a light, however fast the rest of the stretch is. */
const STOP_MPS = 0.4;
const MAX_MPS = 2.2;
/** One fix this fast means a ride, however slow the rest of the stretch is. */
const RIDE_MPS = 3.5;

/** Meters walked and the seconds that took. */
export interface Walked {
  meters: number;
  seconds: number;
}

/** What learning needs of a `GeolocationPosition`. */
export interface Fix {
  lng: number;
  lat: number;
  accuracyM: number;
  /** As the device measured it, when it does. */
  speedMps: number | null;
  timeMs: number;
}

export function speedOf({ meters, seconds }: Walked): number {
  return (meters + PRIOR_S * WALK_SPEED_MPS) / (seconds + PRIOR_S);
}

export function distanceM(p: Fix, q: Fix): number {
  const metersPerDegree = 111_195;
  return Math.hypot((q.lng - p.lng) * metersPerDegree * Math.cos((p.lat * Math.PI) / 180), (q.lat - p.lat) * metersPerDegree);
}

/**
 * Returns a function to call with each fix, which gives the new totals after each stretch that was a walk, else `null`.
 * `onFoot` is whether the time between two moments was all spent walking, or `null` if that isn't known.
 */
export function speedLearner(walked: Walked, onFoot: (fromMs: number, toMs: number) => boolean | null): (fix: Fix) => Walked | null {
  let total = walked;
  let first: Fix | null = null;
  let last: Fix | null = null;
  return (fix) => {
    if (fix.accuracyM > MAX_ACCURACY_M || (fix.speedMps !== null && (fix.speedMps > RIDE_MPS || fix.speedMps < STOP_MPS))) {
      first = last = null;
      return null;
    }
    if (first === null || last === null || fix.timeMs - last.timeMs > MAX_GAP_S * 1000) {
      first = last = fix;
      return null;
    }
    // A repeated fix.
    if (fix.timeMs <= last.timeMs) {
      return null;
    }
    last = fix;
    const seconds = (fix.timeMs - first.timeMs) / 1000;
    if (seconds < STRETCH_S) {
      return null;
    }
    const meters = distanceM(first, fix);
    const walking = onFoot(first.timeMs, fix.timeMs) ?? true;
    first = fix;
    if (!walking || meters < MIN_MPS * seconds || meters > MAX_MPS * seconds) {
      return null;
    }
    const kept = Math.min(1, MEMORY_S / (total.seconds + seconds));
    total = { meters: (total.meters + meters) * kept, seconds: (total.seconds + seconds) * kept };
    return total;
  };
}

/** `null` when it isn't something `speedLearner` could have saved. */
export function parseWalked(text: string | null): Walked | null {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "null");
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 2 || !value.every((v) => typeof v === "number" && Number.isFinite(v))) {
    return null;
  }
  const [meters, seconds] = value as [number, number];
  // A little slack over the rounding.
  return seconds > 0 && seconds <= MEMORY_S + 1 && meters >= MIN_MPS * seconds - 1 && meters <= MAX_MPS * seconds + 1
    ? { meters, seconds } : null;
}

function savedWalked(): Walked {
  try {
    return parseWalked(localStorage.getItem(SPEED_KEY)) ?? { meters: 0, seconds: 0 };
  } catch {
    return { meters: 0, seconds: 0 };
  }
}

let current: Walked | null = null;
let learn: ((fix: Fix) => Walked | null) | null = null;

/** The visitor's walking speed, in meters per second: the usual one until some is learned. In steps, so most plans of a walk share their shade. */
export function walkingSpeedMps(): number {
  current ??= savedWalked();
  return Math.round(speedOf(current) * 20) / 20;
}

export function learnFromPosition({ coords, timestamp }: GeolocationPosition): void {
  current ??= savedWalked();
  learn ??= speedLearner(current, pedometer.walked);
  const learned = learn({
    lng: coords.longitude, lat: coords.latitude, accuracyM: coords.accuracy, speedMps: coords.speed, timeMs: timestamp,
  });
  if (learned === null) {
    return;
  }
  current = learned;
  try {
    localStorage.setItem(SPEED_KEY, JSON.stringify([Math.round(learned.meters), Math.round(learned.seconds)]));
  } catch {
    // Private browsing can refuse storage. It's still used until the app closes.
  }
}
