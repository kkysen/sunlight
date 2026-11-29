import { describeSun, type SunPosition } from "./sun";

export interface SunPanel {
  /** Show the sun's position, labeled with `label` (e.g. "Sat 3:05 pm") unless it's null for now. */
  show(sun: SunPosition, label: string | null): void;
  /** Show a short second line (e.g. about the shadows), or hide it with null. */
  setNote(note: string | null): void;
  /** Show a line about the clouds (e.g. "Clouds 85%"), or hide it with null. */
  setClouds(text: string | null): void;
}

/** Overlay showing the sun's position at the map center, and an optional note under it. */
export function addSunPanel(parent: HTMLElement): SunPanel {
  const panel = document.createElement("div");
  panel.className = "sun-panel";
  const sunLine = document.createElement("div");
  const noteLine = document.createElement("div");
  noteLine.className = "sun-panel-note";
  noteLine.setAttribute("role", "status");
  noteLine.hidden = true;
  const cloudLine = document.createElement("div");
  cloudLine.className = "sun-panel-note";
  cloudLine.setAttribute("role", "status");
  cloudLine.hidden = true;
  panel.append(sunLine, cloudLine, noteLine);
  parent.appendChild(panel);

  return {
    show(sun, label) {
      sunLine.textContent = (label === null ? "" : `${label} · `) + describeSun(sun);
    },
    setNote(note) {
      noteLine.textContent = note ?? "";
      noteLine.hidden = note === null;
    },
    setClouds(text) {
      cloudLine.textContent = text ?? "";
      cloudLine.hidden = text === null;
    },
  };
}
