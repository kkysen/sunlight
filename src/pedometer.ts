/**
 * Counts steps from the phone's accelerometer, since browsers have no pedometer of their own.
 * It only tells walking apart from standing and riding, for `src/walkingSpeed.ts`: nothing of it is saved.
 */

/** How quickly the average that stands for gravity follows, and how much of the jitter is smoothed out, in seconds. */
const GRAVITY_S = 1;
const SMOOTH_S = 0.06;
/** A step swings the smoothed acceleration over this, in m/s², and then back under zero. Riding rarely does. */
const STEP_MPS2 = 0.7;
/** Steps closer together than this, in seconds, are one: nobody walks at 4 a second. */
const MIN_STEP_S = 0.25;
/** The accelerometer has gone quiet after this long, in seconds, such as while the screen is off. */
const QUIET_S = 2;
/** The location's clock can be this far ahead of the accelerometer's, in seconds. */
const MAX_LEAD_S = 10;
/** Walking is this many steps a second, with no pause longer than `MAX_PAUSE_S`. */
const MIN_CADENCE = 1.2;
const MAX_CADENCE = 2.6;
const MAX_PAUSE_S = 2.5;
/** How long steps are remembered, in seconds: longer than the stretches they're asked about. */
const MEMORY_S = 120;

export interface Pedometer {
  /** Takes the size of the acceleration, gravity included, in m/s². */
  sample(mps2: number, timeMs: number): void;
  /** Whether all of the time between was spent walking, or `null` if the accelerometer didn't cover it. */
  walked(fromMs: number, toMs: number): boolean | null;
}

export function createPedometer(): Pedometer {
  let gravity: number | null = null;
  let smooth = 0;
  let armed = true;
  let lastMs = 0;
  /** Since when samples have come without a break. */
  let sinceMs = 0;
  let steps: number[] = [];
  return {
    sample(mps2, timeMs) {
      const seconds = (timeMs - lastMs) / 1000;
      if (gravity === null || seconds > QUIET_S || seconds < 0) {
        gravity = mps2;
        smooth = 0;
        armed = true;
        sinceMs = lastMs = timeMs;
        steps = [];
        return;
      }
      lastMs = timeMs;
      gravity += (mps2 - gravity) * (1 - Math.exp(-seconds / GRAVITY_S));
      smooth += (mps2 - gravity - smooth) * (1 - Math.exp(-seconds / SMOOTH_S));
      if (smooth < 0) {
        armed = true;
      } else if (armed && smooth > STEP_MPS2 && timeMs - (steps.at(-1) ?? 0) >= MIN_STEP_S * 1000) {
        armed = false;
        steps.push(timeMs);
        if (timeMs - (steps[0] ?? timeMs) > 2 * MEMORY_S * 1000) {
          steps = steps.filter((step) => timeMs - step <= MEMORY_S * 1000);
        }
      }
    },
    walked(fromMs, toMs) {
      const lead = Math.max(0, toMs - lastMs);
      const start = fromMs - lead;
      const end = toMs - lead;
      if (gravity === null || sinceMs > start || lead > MAX_LEAD_S * 1000) {
        return null;
      }
      const taken = steps.filter((step) => step >= start && step <= end);
      const cadence = taken.length / ((end - start) / 1000);
      const steady = [...taken, end].every((step, i) => step - (taken[i - 1] ?? start) <= MAX_PAUSE_S * 1000);
      return steady && cadence >= MIN_CADENCE && cadence <= MAX_CADENCE;
    },
  };
}

export const pedometer = createPedometer();

function onMotion({ accelerationIncludingGravity: a }: DeviceMotionEvent): void {
  if (a && a.x !== null && a.y !== null && a.z !== null) {
    pedometer.sample(Math.hypot(a.x, a.y, a.z), Date.now());
  }
}

/** Listens while the location is followed. Browsers that need permission first send nothing until `allowPedometer` gets it. */
export function startPedometer(): void {
  window.addEventListener("devicemotion", onMotion);
}

export function stopPedometer(): void {
  window.removeEventListener("devicemotion", onMotion);
}

const REFUSED_KEY = "sunlight-motion-refused";

/** Whether the accelerometer takes permission, which is only on iPhones and iPads. */
export const asksForMotion = (): boolean => typeof DeviceMotionEvent !== "undefined" && "requestPermission" in DeviceMotionEvent;

/** Asks for the accelerometer where that takes permission (iPhones), which must be from a tap. Once refused, it doesn't ask again. */
export function allowPedometer(): void {
  if (!asksForMotion()) {
    return;
  }
  try {
    if (localStorage.getItem(REFUSED_KEY) !== null) {
      return;
    }
  } catch {
    // Private browsing can refuse storage.
  }
  const { requestPermission } = DeviceMotionEvent as unknown as { requestPermission: () => Promise<PermissionState> };
  requestPermission.call(DeviceMotionEvent).then((state) => {
    if (state === "denied") {
      localStorage.setItem(REFUSED_KEY, "1");
    }
  }).catch(() => {
    // Without it, the speed is still learned, from the location alone.
  });
}
