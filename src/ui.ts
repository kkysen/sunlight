/** Named controls in `index.html`. */
export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) {
    throw new Error(`Missing #${id}`);
  }
  return node as T;
}

const paths = {
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
  pin: "M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  chevron: "m6 9 6 6 6-6",
  settings: "M3 7h3m6 0h9M3 17h9m6 0h3M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm6 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  swap: "M7 20V4L3 8m4-4 4 4m6-4v16l-4-4m4 4 4-4",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5m-11 11L5 19",
  shade: "M2 12a10 10 0 0 1 20 0c-2-2-4.5-2-6.5 0q-3.5-3-7 0Q5 9 2 12ZM12 2v-1M12 11v8a2.5 2.5 0 0 1-5 0M8.5 12Q8 6 12 2q4 4 3.5 10",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2",
  fit: "M3 9V5a2 2 0 0 1 2-2h4m6 0h4a2 2 0 0 1 2 2v4M3 15v4a2 2 0 0 0 2 2h4m6 0h4a2 2 0 0 0 2-2v-4M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  close: "M6 6l12 12M6 18 18 6",
  calendar: "M7 2v4m10-4v4M3 10h18M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 14h.01m4 0h.01M8 17h.01m4 0h.01",
  train: "M4 7q0-5 8-5t8 5v9a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3ZM4 11h16M12 5v6m-4 4h.2m7.6 0h.2M8 19l-3 3m11-3 3 3",
  shadow: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 3v18m0-12 4-4m-4 9 7-7m-7 12 9-9m-5 10 4-4",
  locate: "m3 11 18-8-8 18-2-8-8-2Z",
  sunrise: "M2 17h20M5 21h14M7 17a5 5 0 0 1 10 0M12 8V2m-3 3 3-3 3 3M3 9l2 2m14 0 2-2",
  sunset: "M2 17h20M5 21h14M7 17a5 5 0 0 1 10 0M12 2v6m-3-3 3 3 3-3M3 9l2 2m14 0 2-2",
  cloud: "M6 19a5 5 0 0 1-.6-10 6.8 6.8 0 0 1 13.2 1 4.5 4.5 0 0 1-.1 9H6Z",
  moon: "M21 14a9 9 0 0 1-11-11A9.2 9.2 0 1 0 21 14Z",
};

export function icon(name: keyof typeof paths): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  svg.appendChild(path);
  return svg;
}

export function addIcons(): void {
  for (const placeholder of document.querySelectorAll<HTMLElement>("[data-icon]")) {
    const name = placeholder.dataset.icon;
    if (name && Object.hasOwn(paths, name)) {
      placeholder.replaceWith(icon(name as keyof typeof paths));
    }
  }
}

let noticeTimeout: number | undefined;

interface NoticeAction {
  label: string;
  run: () => void;
}

/** The last notice with a button, which comes back after one that takes its place, as it may be the only chance to press it. */
let actionable: { message: string; untilMs: number; action: NoticeAction } | null = null;

/** Shows a message for a while, with a button if there's something to do about it. Returns what takes it away sooner. */
export function notify(message: string, milliseconds = 4500, action?: NoticeAction): () => void {
  const notice = element("notice");
  const text = document.createTextNode(message);
  notice.replaceChildren(text);
  window.clearTimeout(noticeTimeout);
  const dismiss = (): void => {
    // Unless another message has taken its place.
    if (text.parentNode !== notice) return;
    notice.replaceChildren();
    window.clearTimeout(noticeTimeout);
    const before = actionable;
    actionable = null;
    if (action === undefined && before !== null && before.untilMs > performance.now()) {
      notify(before.message, before.untilMs - performance.now(), before.action);
    }
  };
  if (action !== undefined) {
    actionable = { message, untilMs: performance.now() + milliseconds, action };
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", () => {
      dismiss();
      action.run();
    });
    notice.append(" ", button);
  }
  noticeTimeout = window.setTimeout(dismiss, milliseconds);
  return dismiss;
}
