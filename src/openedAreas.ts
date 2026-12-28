/**
 * Closed areas that the visitor's own location has been inside, which are probably open, so walks go through them from then on.
 * Only a point in each is kept, on this device.
 */
import { closedAreaAt, loadClosedAreas, type ClosedArea, type ClosedData, type LngLat } from "./closedAreas";
import { dataFetch } from "./firstView";
import { releaseSource } from "./tileSource";
import { notify } from "./ui";
import { distanceM, type Fix } from "./walkingSpeed";

const OPENED_KEY = "sunlight-opened";
/** Many more than anyone goes into, so the list can't grow without end. */
const MAX_POINTS = 200;
/**
 * Fixes less exact than this, in meters, say nothing. An area starts 15 m from every open path (`REACH_M` in `closed_build.py`),
 * and about a third of fixes are farther off than their accuracy.
 */
const MAX_ACCURACY_M = 10;
/** One fix can be far off, so being inside takes this many in a row, over this long. */
const MIN_FIXES = 3;
const MIN_STAY_MS = 20_000;
/** Fixes farther apart than this aren't in a row. */
const MAX_GAP_MS = 60_000;
/** Faster than this is a ride, which can go where a walk can't. */
const RIDE_MPS = 3.5;
const NOTICE_MS = 30_000;

/** A point in each area that was opened, and in each that the visitor closed again. */
export interface Opened {
  opened: LngLat[];
  closed: LngLat[];
}

function points(value: unknown): LngLat[] {
  return Array.isArray(value)
    ? value.filter((point): point is LngLat => Array.isArray(point) && point.length === 2
      && point.every((v) => typeof v === "number" && Number.isFinite(v)))
    : [];
}

/** Reads what {@link openedAreas} saved, leaving out whatever is unreadable. */
export function parseOpened(text: string | null): Opened {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "null");
  } catch {
    value = null;
  }
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  return { opened: points(record["opened"]), closed: points(record["closed"]) };
}

function stored(): Opened {
  try {
    return parseOpened(localStorage.getItem(OPENED_KEY));
  } catch {
    return parseOpened(null);
  }
}

function store({ opened, closed }: Opened): void {
  try {
    localStorage.setItem(OPENED_KEY, JSON.stringify({ opened: opened.slice(-MAX_POINTS), closed: closed.slice(-MAX_POINTS) }));
  } catch {
    // Private browsing can refuse storage. They last until the app is closed.
  }
}

/** Returns a function to call with each fix and the closed area it's in, which gives the area once the visitor is surely inside it. */
export function insideDetector(): (fix: Fix, area: ClosedArea | null) => ClosedArea | null {
  let current: ClosedArea | null = null;
  let first: Fix | null = null;
  let lastMs = 0;
  let fixes = 0;
  return (fix, area) => {
    if (fix.accuracyM > MAX_ACCURACY_M) {
      return null;
    }
    const riding = fix.speedMps !== null && fix.speedMps > RIDE_MPS;
    if (area === null || riding) {
      current = first = null;
      return null;
    }
    if (first === null || area !== current || fix.timeMs - lastMs > MAX_GAP_MS) {
      current = area;
      first = fix;
      lastMs = fix.timeMs;
      fixes = 1;
      return null;
    }
    // A repeated fix.
    if (fix.timeMs <= lastMs) {
      return null;
    }
    lastMs = fix.timeMs;
    fixes++;
    const stayMs = fix.timeMs - first.timeMs;
    if (fixes < MIN_FIXES || stayMs < MIN_STAY_MS) {
      return null;
    }
    // Not every device measures the speed.
    if (distanceM(first, fix) > RIDE_MPS * (stayMs / 1000)) {
      first = null;
      return null;
    }
    return area;
  };
}

/** `onChange` is called when an area is opened, or closed again. */
export function openedAreas(onChange: () => void): {
  points: () => LngLat[];
  visit: (position: GeolocationPosition) => void;
} {
  const saved = stored();
  const load = releaseSource(() => loadClosedAreas(`${import.meta.env.BASE_URL}data/walk/`, dataFetch), { failureRetryMs: 60_000 });
  const detect = insideDetector();

  function visitIn(data: ClosedData, fix: Fix): void {
    const point: LngLat = [Number(fix.lng.toFixed(6)), Number(fix.lat.toFixed(6))];
    const area = detect(fix, closedAreaAt(data, point));
    if (area === null || [...saved.opened, ...saved.closed].some((known) => closedAreaAt(data, known) === area)) {
      return;
    }
    saved.opened.push(point);
    store(saved);
    onChange();
    notify("This area is marked as closed, but you've been inside, so your walks may now go through it.", NOTICE_MS, {
      label: "Keep closed",
      run: () => {
        saved.opened = saved.opened.filter((other) => other !== point);
        saved.closed.push(point);
        store(saved);
        onChange();
      },
    });
  }

  return {
    points: () => saved.opened,
    visit: ({ coords, timestamp }) => {
      if (coords.accuracy > MAX_ACCURACY_M) {
        return;
      }
      const fix = { lng: coords.longitude, lat: coords.latitude, accuracyM: coords.accuracy, speedMps: coords.speed, timeMs: timestamp };
      // Without them, such as offline, closed areas stay closed.
      load().then((data) => visitIn(data, fix)).catch(console.warn);
    },
  };
}
