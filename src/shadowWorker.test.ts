import { afterEach, expect, it, vi } from "vitest";
import * as decks from "./decks";
import * as meshes from "./shadowMesh";
import type { ShadowCancel, ShadowRequest, ShadowResponse } from "./shadowProtocol";
import * as buildings from "./tileSource";
import { decodeTile } from "./tiles";
import * as trees from "./treeTiles";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("loads trees alongside buildings, skips cancelled work, and never waits on a past view's tiles", async () => {
  vi.useFakeTimers();
  const worker = Object.assign(new EventTarget(), { postMessage: vi.fn<(response: ShadowResponse) => void>() });
  vi.stubGlobal("self", worker);
  const send = (data: ShadowRequest | ShadowCancel): void => {
    worker.dispatchEvent(new MessageEvent("message", { data }));
  };
  vi.spyOn(decks, "loadDeckSource").mockResolvedValue(new decks.DeckSource([], "", () => Promise.reject(new Error("no tiles"))));
  vi.spyOn(buildings, "loadBuildingData").mockResolvedValue({
    version: "", manifest: { tiles: [], maxHeightM: 0 },
    tiles: new buildings.TileCache(async () => new Uint8Array(), 1, decodeTile),
  });
  vi.spyOn(trees, "loadTreeData").mockResolvedValue({
    version: "", manifest: { tiles: [], maxTopM: 0, maxRadiusM: 0 },
    tiles: new buildings.TileCache(async () => new Uint8Array(), 1, trees.decodeTreeTile),
  });
  const loadTrees = vi.spyOn(trees, "treesForArea");
  const mesh = vi.spyOn(meshes, "shadowMesh");
  let finishTiles: () => void = () => { throw new Error("no tiles pending"); };
  vi.spyOn(buildings, "buildingsForArea").mockImplementationOnce(() => new Promise((resolve) => {
    finishTiles = () => resolve({ buildings: [], tiles: 0, failedTiles: 0 });
  }));
  await import("./shadowWorker");
  const view: ShadowRequest = {
    id: 1, area: { west: -74, south: 40.75, east: -73.98, north: 40.77 },
    sun: { azimuthDeg: 180, altitudeDeg: 30 }, dateMs: 0, detail: { trees: true, terrain: false },
  };
  send(view);
  await vi.runAllTimersAsync();
  expect(loadTrees).toHaveBeenCalledTimes(1);
  expect(worker.postMessage).not.toHaveBeenCalled();
  send({ ...view, id: 2 });
  await vi.runAllTimersAsync();
  expect(worker.postMessage.mock.calls[0]?.[0]).toMatchObject({ type: "shadow", id: 2 });
  finishTiles();
  await vi.runAllTimersAsync();
  send({ ...view, id: 3 });
  send({ type: "cancel" });
  await vi.runAllTimersAsync();
  expect(loadTrees).toHaveBeenCalledTimes(2);
  expect(mesh).toHaveBeenCalledTimes(1);
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
});
