/**
 * On a first visit, map requests can beat service worker installation.
 * Remember only those URLs, then pass them through the normal runtime caching rules.
 * The ordinary HTTP cache can supply the bytes without repeating the download.
 */
let early: Set<string> | null = null;

/** Stay bounded even if the browser never allows the service worker to install. */
function remember(url: string): void {
  if (early && early.size < 256) early.add(url);
}

async function save(url: string): Promise<void> {
  try {
    if (!await caches.match(url)) {
      await fetch(url, { cache: "force-cache" });
    }
  } catch {
    // A first visit can go offline before installation finishes.
  }
}

export function rememberFirstView(): void {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator) || navigator.serviceWorker.controller) return;
  early = new Set();
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    early?.forEach((url) => void save(url));
    early = null;
  }, { once: true });
}

export function mapRequest(url: string): { url: string } {
  if (early && url.startsWith("https://tiles.openfreemap.org/")) remember(url);
  return { url };
}

export function dataFetch(url: string, init?: RequestInit): Promise<Response> {
  remember(url);
  return fetch(url, init);
}

/** Dedicated workers don't consistently expose the page's service worker controller. */
export function includeFirstView(worker: Worker): void {
  if (early === null) return;
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = (event: MessageEvent<unknown>) => {
    if (Array.isArray(event.data)) {
      for (const url of event.data) {
        if (typeof url === "string" && url.startsWith(`${import.meta.env.BASE_URL}data/`)) void save(url);
      }
    }
    port1.close();
  };
  worker.postMessage("remember-first-view", [port2]);
  navigator.serviceWorker.addEventListener("controllerchange", () => port1.postMessage("ready"), { once: true });
}

/** In a worker, remember data requests only until the page gains a controller. */
export function recordFirstView(event: MessageEvent<unknown>): boolean {
  if (event.data !== "remember-first-view") return false;
  const port = event.ports[0];
  if (!port) return false;
  const requests = new Set<string>();
  early = requests;
  port.onmessage = () => {
    early = null;
    port.postMessage([...requests]);
    port.close();
  };
  return true;
}
