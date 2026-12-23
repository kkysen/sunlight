/** How often an app left open checks for a new version, besides each time it's shown again. */
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** Installs the service worker, and calls `onUpdate` with each new version of it once it's ready to be used. */
async function watchForUpdates(onUpdate: (worker: ServiceWorker) => void): Promise<void> {
  const registration = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);

  function watch(worker: ServiceWorker | null): void {
    function check(): void {
      // Without an active one, this is the first install, not an update.
      if (worker?.state === "installed" && registration.active !== null) {
        onUpdate(worker);
      }
    }
    check();
    worker?.addEventListener("statechange", check);
  }

  watch(registration.waiting);
  watch(registration.installing);
  registration.addEventListener("updatefound", () => {
    watch(registration.installing);
  });

  // Browsers check for updates when a page opens, but an installed app can stay open for days.
  function checkForUpdate(): void {
    // This fails offline, and the next check is soon enough.
    registration.update().catch(console.warn);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      checkForUpdate();
    }
  });
  window.setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);
}

function reloadTo(worker: ServiceWorker): void {
  function check(): void {
    // It can be active already, if another tab reloaded to it first.
    if (worker.state === "activated") {
      location.reload();
    }
  }
  check();
  worker.addEventListener("statechange", check);
  // Workbox's service worker waits for this message.
  worker.postMessage({ type: "SKIP_WAITING" });
}

/** Installs the service worker, and says in `parent` when there is a new version, with a button that reloads to it. */
export function offerUpdates(parent: HTMLElement): void {
  // The service worker is only made by the build.
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) {
    return;
  }
  let newest: ServiceWorker | null = null;
  const notice = document.createElement("div");
  notice.className = "update";
  notice.setAttribute("role", "status");
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Reload";
  button.addEventListener("click", () => {
    if (newest !== null) {
      reloadTo(newest);
    }
  });
  parent.append(notice);
  watchForUpdates((worker) => {
    newest = worker;
    notice.replaceChildren("New version available. ", button);
  }).catch(console.warn); // Without a service worker, the app still works online.
}
