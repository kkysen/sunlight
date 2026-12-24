import { cachedCloudCover, isOvercast } from "./clouds";
import { formatClock, setDepartureMs } from "./departure";
import { routeFeatures, sameLine, type Point, type Walk } from "./routeMap";
import type { RouteRequest } from "./routeProtocol";
import { betterDeparture, describeRoute, walkStats } from "./routeSummary";
import { element } from "./ui";

/** Compare the two actual walks at the same departure. Switching between them doesn't route again. */
export function routeResults(
  draw: (features: ReturnType<typeof routeFeatures> | null) => void,
  setWindow: (hours: number) => void,
  setStatus: (text: string) => void,
) {
  const panel = element("results");
  const choices = element("routes");
  const use = element("use-time");
  const exposure = element("exposure");
  let shown: { walk: Walk; request: RouteRequest; forecast: Point } | null = null;
  let shortest = false;
  let colorByShade = false;

  function renderStatus(): void {
    if (shown === null) {
      return;
    }
    const { walk, request, forecast } = shown;
    const departure = walk.window?.departureMs ?? request.departureMs;
    const clouds = cachedCloudCover(forecast[1], forecast[0], departure);
    const first = walk.window?.departures[0];
    const parts: string[] = [];
    const comparingShortest = shortest && !sameLine(walk.line, walk.shortestLine);
    const better = comparingShortest ? null : betterDeparture(walk);
    use.hidden = better === null;
    if (better !== null) {
      use.textContent = `Use ${formatClock(better)}`;
    }
    if (first && comparingShortest) {
      parts.push(`Shortest walk at ${formatClock(departure)}.`);
    } else if (first && better !== null) {
      const share = Math.round(100 * first.targetFraction);
      parts.push(`Best at ${formatClock(departure)} · ${share}% ${request.mode} at ${formatClock(first.departureMs)}`);
    } else if (first && walk.lengthOnly === null) {
      parts.push(`${formatClock(departure)} is the best time in this window`);
    }
    if (walk.lengthOnly === "sunDown") {
      parts.push("Sun is down. Showing the shortest walk.");
    } else if (walk.lengthOnly === "noShadowData") {
      parts.push("No shadow data. Showing the shortest walk.");
    } else if (clouds !== null && isOvercast(clouds)) {
      parts.push("Overcast skies may soften the difference.");
    }
    if (walk.failedTiles > 0) {
      parts.push("Some map data is missing.");
    }
    setStatus(parts.join(" "));
  }

  function select(direct: boolean): void {
    if (shown === null) {
      return;
    }
    const { walk, request } = shown;
    shortest = direct;
    const stats = direct ? walkStats(walk.shortestLengthM, walk.shortestTargetM) : walkStats(walk.lengthM, walk.targetM);
    const caption = `${stats.minutes} min · ${stats.distance}`;
    element("planner").dataset.summary = caption;
    if (element("plan").hidden) {
      element("fold-label").textContent = caption;
    }
    for (const option of choices.querySelectorAll("button")) {
      option.setAttribute("aria-pressed", String(shortest === (option.dataset.route === "shortest")));
    }
    draw(routeFeatures(walk, request, shortest, colorByShade));
    renderStatus();
  }

  function show(walk: Walk, request: RouteRequest, forecast: Point): void {
    shown = { walk, request, forecast };
    const same = sameLine(walk.line, walk.shortestLine);
    const mode = request.mode;
    const option = (direct: boolean): HTMLElement => {
      const stats = direct ? walkStats(walk.shortestLengthM, walk.shortestTargetM) : walkStats(walk.lengthM, walk.targetM);
      const row = document.createElement(same ? "div" : "button");
      row.className = "walk-option";
      row.dataset.route = direct ? "shortest" : "preferred";
      if (!same) {
        row.addEventListener("click", () => select(direct));
      }
      const title = document.createElement("span");
      title.className = "walk-label";
      title.textContent = direct || same ? "Shortest" : mode === "sun" ? "More sun" : "More shade";
      const duration = document.createElement("b");
      duration.textContent = `${stats.minutes} min`;
      const distance = document.createElement("span");
      distance.textContent = stats.distance;
      row.append(title, duration, distance);
      if (walk.lengthOnly === null) {
        const share = document.createElement("span");
        share.className = "walk-share";
        share.textContent = `${stats.percent}% ${mode}`;
        share.style.setProperty("--share", `${stats.percent}%`);
        row.append(share);
      }
      return row;
    };
    const refocus = choices.contains(document.activeElement);
    choices.replaceChildren(option(false));
    if (!same) {
      choices.append(option(true));
    }
    choices.setAttribute("aria-label", describeRoute(walk, mode));
    exposure.hidden = walk.exposure === undefined;
    select(shortest);
    if (refocus) {
      choices.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    }
  }

  exposure.addEventListener("click", () => {
    colorByShade = !colorByShade;
    exposure.setAttribute("aria-pressed", String(colorByShade));
    select(shortest);
  });
  use.addEventListener("click", () => {
    const better = shown && betterDeparture(shown.walk);
    if (better !== null) {
      setWindow(0);
      setDepartureMs(better);
    }
  });

  return {
    show,
    hasWalk: () => shown !== null,
    refreshStatus: renderStatus,
    swapRoute: () => select(!shortest),
    points: () => shown === null ? [] : [...shown.walk.line, ...shown.walk.shortestLine],
    reset(keepLine: boolean, resetChoice = false): void {
      shown = null;
      if (resetChoice) {
        shortest = false;
      }
      use.hidden = true;
      if (keepLine) {
        for (const button of choices.querySelectorAll("button")) {
          button.setAttribute("aria-disabled", "true");
        }
      } else {
        exposure.hidden = true;
        delete element("planner").dataset.summary;
        if (element("plan").hidden) {
          element("fold-label").textContent = "Show walk";
        }
        draw(null);
        choices.replaceChildren();
        choices.removeAttribute("aria-label");
      }
      panel.hidden = false;
    },
  };
}
