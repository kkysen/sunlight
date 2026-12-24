import { getTimes } from "suncalc";
import { isOvercast } from "./clouds";
import {
  ceilToInputStep, dayBounds, formatClock, fromInputValue, getDepartureMs,
  NYC_ZONE, setDepartureMs, toInputValue,
} from "./departure";
import { compassPoint, describeSun, isSunUp, type SunPosition } from "./sun";
import { element, icon } from "./ui";

const MINUTE = 60_000;
const dateFormat = new Intl.DateTimeFormat("en-US", { timeZone: NYC_ZONE, month: "short", day: "numeric" });
const weekday = new Intl.DateTimeFormat("en-US", { timeZone: NYC_ZONE, weekday: "short" });

export interface SunPanel {
  show(sun: SunPosition, date: Date, lat: number, lng: number): void;
  setNote(note: string | null, action?: () => void): void;
  setClouds(percent: number | null): void;
}

/** The marker follows the same quadratic curve as the path between sunrise and sunset. */
function drawDay(start: number, end: number, rise: number, set: number, ms: number): void {
  const x = (time: number): number => (time - start) / (end - start) * 480;
  const a = x(rise);
  const b = x(set);
  const curve = `M${a} 40 Q${(a + b) / 2} -20 ${b} 40`;
  element("day-line").setAttribute("d", curve);
  element("daylight-fill").setAttribute("d", `${curve} Z`);
  element("night-line").setAttribute("d", `M0 40 H${a} M${b} 40 H480`);
  const phase = Math.max(0, Math.min(1, (ms - rise) / (set - rise)));
  const orb = element("orb");
  orb.style.left = `${x(ms) / 4.8}%`;
  orb.style.top = `${(40 - 120 * phase * (1 - phase)) / 54 * 100}%`;
}

export function addSunPanel(): SunPanel {
  const timeline = element("timeline");
  const fold = element("fold-time");
  const edit = element("time-edit");
  const input = element<HTMLInputElement>("departure");
  const scrub = element<HTMLInputElement>("scrub");
  const when = element("when");
  const now = element("now");
  const noon = element("noon");
  const shadowNote = element("shadow-note");
  let start = 0;
  let midday = 0;
  let dayKey = "";
  let rise = 0;
  let set = 0;
  let end = 0;
  let sunUp = false;

  function expand(expanded: boolean): void {
    timeline.hidden = !expanded;
    fold.setAttribute("aria-expanded", String(expanded));
    fold.setAttribute("aria-label", expanded ? "Collapse timeline" : "Expand timeline");
    if (!expanded) {
      showEditor(false);
    }
  }

  function showEditor(open: boolean): void {
    edit.hidden = !open;
    when.setAttribute("aria-expanded", String(open));
    if (open) {
      expand(true);
      input.value = toInputValue(getDepartureMs() ?? ceilToInputStep(Date.now()));
      input.setCustomValidity("");
      input.focus({ preventScroll: true });
    }
  }

  /** Typing a year passes through invalid ones such as 0202, so only `report` problems when asked. */
  function commitTime(report: boolean): boolean {
    const current = getDepartureMs();
    // The repeated hour in November reads the same twice. Leaving it alone keeps the one chosen.
    if (current !== null && input.value === toInputValue(current)) {
      return true;
    }
    const ms = fromInputValue(input.value);
    if (ms === null && (input.value !== "" || input.validity.badInput)) {
      input.setCustomValidity("Choose a valid New York date and time.");
    }
    if (!(report ? input.reportValidity() : input.checkValidity())) {
      return false;
    }
    setDepartureMs(ms);
    return true;
  }

  function done(): void {
    if (commitTime(true)) {
      showEditor(false);
      when.focus({ preventScroll: true });
    }
  }

  fold.addEventListener("click", () => expand(Boolean(timeline.hidden)));
  when.addEventListener("click", () => showEditor(Boolean(edit.hidden)));
  element("leave").addEventListener("click", () => showEditor(true));
  element("done").addEventListener("click", done);
  input.addEventListener("input", () => input.setCustomValidity(""));
  input.addEventListener("change", () => commitTime(false));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      done();
    } else if (event.key === "Escape") {
      showEditor(false);
      when.focus({ preventScroll: true });
    }
  });
  now.addEventListener("click", () => {
    showEditor(false);
    setDepartureMs(null);
  });
  noon.addEventListener("click", () => {
    showEditor(false);
    setDepartureMs(ceilToInputStep(midday));
  });
  scrub.addEventListener("input", () => {
    showEditor(false);
    setDepartureMs(start + scrub.valueAsNumber * MINUTE);
  });
  const shortScreen = window.matchMedia("(max-height: 479px)");
  expand(!shortScreen.matches);
  shortScreen.addEventListener("change", () => {
    if (edit.hidden) expand(!shortScreen.matches);
  });

  return {
    show(sun, date, lat, lng) {
      const ms = date.getTime();
      const key = `${toInputValue(ms).slice(0, 10)}/${lat.toFixed(3)}/${lng.toFixed(3)}`;
      if (key !== dayKey) {
        dayKey = key;
        ({ start, end } = dayBounds(ms));
        const times = getTimes(new Date((start + end) / 2), lat, lng);
        rise = times.sunrise?.getTime() ?? start;
        set = times.sunset?.getTime() ?? end;
        midday = times.solarNoon.getTime();
        element("sunrise").textContent = formatClock(rise);
        element("sunset").textContent = formatClock(set);
        scrub.max = String((end - start) / MINUTE - 5);
      }
      const live = getDepartureMs() === null;
      const today = start <= Date.now() && Date.now() < end;
      element("day-label").textContent = `${today ? "Today" : weekday.format(ms)}, ${dateFormat.format(ms)}`;
      element("time-label").textContent = formatClock(ms);
      when.setAttribute("aria-label", `Change departure, ${dateFormat.format(ms)}, ${formatClock(ms)} New York time`);
      now.setAttribute("aria-pressed", String(live));
      if (!edit.hidden && document.activeElement !== input) {
        input.value = toInputValue(live ? ceilToInputStep(ms) : ms);
      }
      scrub.valueAsNumber = (ms - start) / MINUTE;
      scrub.setAttribute("aria-valuetext", formatClock(ms));
      drawDay(start, end, rise, set, ms);
      const up = isSunUp(sun);
      sunUp = up;
      const orb = element("orb");
      if (orb.classList.contains("night") === up) {
        orb.classList.toggle("night", !up);
        orb.replaceChildren(icon(up ? "sun" : "moon"));
      }
      const position = element("position");
      const elevation = sun.altitudeDeg < 1 ? "<1" : Math.round(sun.altitudeDeg);
      position.textContent = up ? `${Math.round(sun.azimuthDeg) % 360}° ${compassPoint(sun.azimuthDeg)} · ${elevation}° up` : "Sun is down";
      position.title = describeSun(sun);
      noon.hidden = up;
    },
    setNote(note, action) {
      if (shadowNote.textContent === (note ?? "")) return;
      if (note && action) {
        const button = document.createElement("button");
        button.textContent = note;
        button.addEventListener("click", action);
        shadowNote.replaceChildren(button);
      } else {
        shadowNote.textContent = note ?? "";
      }
    },
    setClouds(percent) {
      element("clouds").hidden = percent === null;
      if (percent !== null) {
        const overcast = isOvercast(percent) && sunUp;
        element("cloud-text").textContent = `${Math.round(percent)}% clouds${overcast ? " · little direct sun" : ""}`;
      }
    },
  };

}
