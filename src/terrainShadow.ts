import type { LocalProjection } from "./projection";
import { shadowDirection } from "./shadow";
import type { SunPosition } from "./sun";
import {
  BLOCK_CELLS,
  BLOCKS,
  CELL_UNITS,
  GROUND_FLOOR_M,
  TERRAIN_CELLS,
  TERRAIN_SAMPLES,
  type DecodedTerrainTile,
  type TerrainField,
} from "./terrainTiles";
import { TILE_UNITS } from "./tiles";
import { latToGrid, lngToGrid } from "./walkGraph";

/**
 * Shadows the ground casts on itself (a cliff over the park below it), and where other shadows land on it.
 * A point is in one when its ray toward the sun passes under the terrain.
 * Rays are only followed from where that can happen: in most of the city no slope is as steep as the sun is high,
 * and nothing farther off is high enough, which is settled for a whole block of ground at a time.
 */

/** How far under the terrain, in meters, a ray must pass: the tiles' step, so their rounding casts no shadow. */
const DEPTH_M = 0.1;

const BLOCK_UNITS = BLOCK_CELLS * CELL_UNITS;

/** Halvings that place an edge of a shadow between two samples, to about 2 mm. */
const BISECTIONS = 10;

/** How closely a landing is placed, in meters. */
const LANDING_M = 0.05;

/** A block's address as one number: zoom 15 has 2^15 tiles of 2^5 blocks a side. */
function blockKey(bx: number, by: number): number {
  return by * 2 ** 20 + bx;
}

/**
 * Slower than this, in grid units per meter, a ray never leaves its square on that side: it drifts under 0.1 mm in 1,000 m.
 * With the sun due east, rounding makes the southward part about 1e-14 instead of 0,
 * and a ray starting right on an edge would then cross it only by thousands of 1 mm steps.
 */
const STILL = 1e-6;

/** Meters until a ray going `(dX, dY)` grid units per meter from `(x, y)` is just past its square of a grid `size` units wide. */
function leaves(x: number, y: number, dX: number, dY: number, size: number): number {
  const left = (at: number, d: number): number =>
    d > STILL ? ((Math.floor(at / size) + 1) * size - at) / d : d < -STILL ? (Math.floor(at / size) * size - at) / d : Infinity;
  return Math.min(left(x, dX), left(y, dY)) + 1e-3;
}

/** What the shadows of every sun need of a field's blocks, made as it's asked for. */
class TerrainBlocks {
  /** No loaded ground is higher, in meters. */
  readonly highestM: number;
  private readonly tileTops = new Map<DecodedTerrainTile, number>();
  /** Per tile, each block's steepest slope, in decimeters per cell. */
  private readonly slopes = new Map<DecodedTerrainTile, Float32Array>();
  private readonly nearTops = new Map<number, number>();
  private readonly nearSlopes = new Map<number, number>();

  constructor(private readonly field: TerrainField) {
    let highestM = -Infinity;
    for (const tile of field.loadedTiles()) {
      let top = -Infinity;
      for (const value of tile.blockMax) {
        top = Math.max(top, value);
      }
      this.tileTops.set(tile, Math.max(top / 10, GROUND_FLOOR_M));
      highestM = Math.max(highestM, top / 10);
    }
    this.highestM = Math.max(highestM, GROUND_FLOOR_M);
  }

  tileTopM(tile: DecodedTerrainTile): number {
    return this.tileTops.get(tile) ?? Infinity;
  }

  /** A block's lowest ground, or `NaN` when it isn't loaded. */
  lowestM(bx: number, by: number): number {
    const tile = this.field.tileAt(Math.floor(bx / BLOCKS), Math.floor(by / BLOCKS));
    return tile === undefined ? NaN : Math.max((tile.blockMin[(by % BLOCKS) * BLOCKS + (bx % BLOCKS)] as number) / 10, GROUND_FLOOR_M);
  }

  /** The highest ground of a block and the 8 around it (`-Infinity` when none is loaded). */
  nearTopM(bx: number, by: number): number {
    const key = blockKey(bx, by);
    let topM = this.nearTops.get(key);
    if (topM === undefined) {
      let top = -Infinity;
      this.around(bx, by, 1, (tile, i) => {
        top = Math.max(top, tile.blockMax[i] as number);
      });
      topM = top === -Infinity ? top : Math.max(top / 10, GROUND_FLOOR_M);
      this.nearTops.set(key, topM);
    }
    return topM;
  }

  /** The steepest slope of a block and the 24 around it, in decimeters per cell. */
  nearSlope(bx: number, by: number): number {
    const key = blockKey(bx, by);
    let slope = this.nearSlopes.get(key);
    if (slope === undefined) {
      let steepest = 0;
      this.around(bx, by, 2, (tile, i) => {
        steepest = Math.max(steepest, this.tileSlopes(tile)[i] as number);
      });
      slope = steepest;
      this.nearSlopes.set(key, slope);
    }
    return slope;
  }

  /** The steepest slope of block `i` of a tile, in decimeters per cell. */
  slope(tile: DecodedTerrainTile, i: number): number {
    return this.tileSlopes(tile)[i] as number;
  }

  private around(bx: number, by: number, blocks: number, visit: (tile: DecodedTerrainTile, i: number) => void): void {
    for (let y = by - blocks; y <= by + blocks; y++) {
      for (let x = bx - blocks; x <= bx + blocks; x++) {
        const tile = this.field.tileAt(Math.floor(x / BLOCKS), Math.floor(y / BLOCKS));
        if (tile !== undefined) {
          visit(tile, (y % BLOCKS) * BLOCKS + (x % BLOCKS));
        }
      }
    }
  }

  private tileSlopes(tile: DecodedTerrainTile): Float32Array {
    let slopes = this.slopes.get(tile);
    if (slopes === undefined) {
      slopes = new Float32Array(BLOCKS * BLOCKS);
      const { values } = tile;
      for (let row = 0; row < TERRAIN_CELLS; row++) {
        for (let col = 0; col < TERRAIN_CELLS; col++) {
          const i = row * TERRAIN_SAMPLES + col;
          const nw = values[i] as number;
          const ne = values[i + 1] as number;
          const sw = values[i + TERRAIN_SAMPLES] as number;
          const se = values[i + TERRAIN_SAMPLES + 1] as number;
          // In a bilinear cell, the slope along each axis is between those of its two sides.
          const east = Math.max(Math.abs(ne - nw), Math.abs(se - sw));
          const south = Math.max(Math.abs(sw - nw), Math.abs(se - ne));
          const block = Math.floor(row / BLOCK_CELLS) * BLOCKS + Math.floor(col / BLOCK_CELLS);
          slopes[block] = Math.max(slopes[block] as number, Math.sqrt(east * east + south * south));
        }
      }
      this.slopes.set(tile, slopes);
    }
    return slopes;
  }
}

const blocksCache = new WeakMap<TerrainField, TerrainBlocks>();

/** The terrain's own shadow for one sun. */
export class TerrainShadow {
  private readonly blocks: TerrainBlocks;
  /** Tangent of the sun's altitude: how far a ray rises per meter. */
  private readonly rise: number;
  /** Grid units per meter toward the sun. */
  private readonly dX: number;
  private readonly dY: number;
  private readonly cellM: number;
  private readonly blockM: number;
  /** Per block, whether any of its ground can be in shadow. */
  private readonly possible = new Map<number, boolean>();

  /** `sun` must be up. No ground farther than `maxLengthM` casts a shadow. Distances are taken at `projection`'s latitude. */
  constructor(
    private readonly field: TerrainField,
    sun: SunPosition,
    private readonly maxLengthM: number,
    private readonly projection: LocalProjection,
  ) {
    let blocks = blocksCache.get(field);
    if (blocks === undefined) {
      blocks = new TerrainBlocks(field);
      blocksCache.set(field, blocks);
    }
    this.blocks = blocks;
    this.rise = Math.tan((sun.altitudeDeg * Math.PI) / 180);
    const [awayX, awayY] = shadowDirection(sun);
    // By the projection's own scale, as the buildings' shadows are, 0.1% from `metersPerUnit`'s.
    const unitM = 1 / (lngToGrid(projection.unproject(1, 0)[0]) - lngToGrid(projection.refLng));
    // Toward the sun, and grid Y grows southward.
    this.dX = -awayX / unitM;
    this.dY = awayY / unitM;
    this.cellM = CELL_UNITS * unitM;
    this.blockM = BLOCK_UNITS * unitM;
  }

  /**
   * Call `add(from, to)` for each part of the stretch from `(ax, ay)` to `(bx, by)` (local meters) in the terrain's shadow,
   * as fractions of it, in order.
   * The ray starts at the stretch's ground, linear from `zA` to `zB`, or at the terrain where that is higher:
   * a path's ground may dip up to 0.25 m under the terrain, and a bridge's deck stands over it.
   * Sampled every half cell, so a narrower shadow or gap can be missed.
   * A zero-length stretch is one point, and gets all of `[0, 1]` when it's shaded.
   */
  shadedParts(ax: number, ay: number, bx: number, by: number, zA: number, zB: number, add: (from: number, to: number) => void): void {
    const [lngA, latA] = this.projection.unproject(ax, ay);
    const [lngB, latB] = this.projection.unproject(bx, by);
    const XA = lngToGrid(lngA);
    const YA = latToGrid(latA);
    const XB = lngToGrid(lngB);
    const YB = latToGrid(latB);
    if (!this.anyPossible(Math.min(XA, XB), Math.min(YA, YB), Math.max(XA, XB), Math.max(YA, YB))) {
      return;
    }
    const at = (w: number): boolean => this.shaded(XA + w * (XB - XA), YA + w * (YB - YA), zA + w * (zB - zA));
    if (ax === bx && ay === by) {
      if (at(0)) {
        add(0, 1);
      }
      return;
    }
    const steps = Math.max(1, Math.ceil(Math.hypot(XB - XA, YB - YA) / (CELL_UNITS / 2)));
    let before = at(0);
    let from = 0;
    for (let i = 1; i <= steps; i++) {
      const now = at(i / steps);
      if (now !== before) {
        let lo = (i - 1) / steps;
        let hi = i / steps;
        for (let k = 0; k < BISECTIONS; k++) {
          const mid = (lo + hi) / 2;
          if (at(mid) === before) {
            lo = mid;
          } else {
            hi = mid;
          }
        }
        if (before) {
          add(from, hi);
        } else {
          from = hi;
        }
        before = now;
      }
    }
    if (before) {
      add(from, 1);
    }
  }

  /** Whether the point, at `zM` or on the terrain if that's higher, is in the terrain's shadow. */
  shaded(X: number, Y: number, zM: number): boolean {
    const groundM = this.field.groundAt(X, Y);
    return this.blockPossible(Math.floor(X / BLOCK_UNITS), Math.floor(Y / BLOCK_UNITS))
      && this.rayMeetsGround(X, Y, groundM > zM ? groundM : zM);
  }

  /** Whether the ground at the point is in the terrain's shadow; never where the ground isn't known. */
  groundShaded(X: number, Y: number): boolean {
    return this.blockPossible(Math.floor(X / BLOCK_UNITS), Math.floor(Y / BLOCK_UNITS))
      && !Number.isNaN(this.field.groundAt(X, Y))
      && this.shaded(X, Y, -Infinity);
  }

  /**
   * Meters along the shadows from `(X, Y)` to where the ray through `topM` there meets the ground, at most `maxM`.
   * It's 0 when the ground is already higher there. Ground that isn't known is taken as level, at `unknownM`.
   */
  landingM(X: number, Y: number, topM: number, maxM: number, unknownM: number): number {
    const { field, blocks, rise } = this;
    // Away from the sun, along which the ray falls.
    const dX = -this.dX;
    const dY = -this.dY;
    const climbPerSlope = 1 / (10 * this.cellM);
    /** The farthest the ray is known to be over the ground. */
    let clearM = 0;
    let s = 0;
    while (s < maxM) {
      const x = X + s * dX;
      const y = Y + s * dY;
      const rayM = topM - s * rise;
      const tile = field.tileAt(Math.floor(x / TILE_UNITS), Math.floor(y / TILE_UNITS));
      if (tile === undefined) {
        const leavesM = leaves(x, y, dX, dY, TILE_UNITS);
        const levelM = (topM - unknownM) / rise;
        if (levelM <= s + leavesM) {
          return Math.min(Math.max(levelM, s), maxM);
        }
        s += leavesM;
        clearM = s;
        continue;
      }
      const leavesM = leaves(x, y, dX, dY, BLOCK_UNITS);
      const block = Math.floor((y % TILE_UNITS) / BLOCK_UNITS) * BLOCKS + Math.floor((x % TILE_UNITS) / BLOCK_UNITS);
      if (Math.max((tile.blockMax[block] as number) / 10, GROUND_FLOOR_M) < rayM - leavesM * rise) {
        s += leavesM;
        clearM = s;
        continue;
      }
      const aboveM = rayM - field.groundAt(x, y);
      if (aboveM <= 0) {
        let lo = Math.min(clearM, s);
        let hi = s;
        while (hi - lo > LANDING_M) {
          const mid = (lo + hi) / 2;
          if (field.groundAt(X + mid * dX, Y + mid * dY) >= topM - mid * rise) {
            hi = mid;
          } else {
            lo = mid;
          }
        }
        return hi;
      }
      clearM = s;
      const closing = blocks.slope(tile, block) * climbPerSlope + rise;
      s += Math.max(this.cellM / 2, Math.min(aboveM / closing, leavesM));
    }
    return maxM;
  }

  /** Follow the ray from `(X, Y, zM)` toward the sun, by half cells or more where it's too high to meet the ground sooner. */
  private rayMeetsGround(X: number, Y: number, zM: number): boolean {
    const { field, blocks, rise, dX, dY } = this;
    const lastM = Math.min(this.maxLengthM, (blocks.highestM - zM - DEPTH_M) / rise);
    const stepM = this.cellM / 2;
    // From decimeters per cell to meters per meter.
    const climbPerSlope = 1 / (10 * this.cellM);
    let s = stepM;
    while (s <= lastM) {
      const x = X + s * dX;
      const y = Y + s * dY;
      const rayM = zM + DEPTH_M + s * rise;
      const tile = field.tileAt(Math.floor(x / TILE_UNITS), Math.floor(y / TILE_UNITS));
      // The ray only rises, so what it's above here it stays above.
      if (tile === undefined || blocks.tileTopM(tile) <= rayM) {
        s += leaves(x, y, dX, dY, TILE_UNITS);
        continue;
      }
      const block = Math.floor((y % TILE_UNITS) / BLOCK_UNITS) * BLOCKS + Math.floor((x % TILE_UNITS) / BLOCK_UNITS);
      if ((tile.blockMax[block] as number) / 10 <= rayM) {
        s += leaves(x, y, dX, dY, BLOCK_UNITS);
        continue;
      }
      const aboveM = rayM - field.groundAt(x, y);
      if (aboveM < 0) {
        return true;
      }
      // Until it leaves the block, the ray can't meet the ground before the ground has climbed that far, at the block's steepest.
      const climb = blocks.slope(tile, block) * climbPerSlope - rise;
      const clearM = climb > 0 ? aboveM / climb : Infinity;
      s += Math.max(stepM, Math.min(clearM, leaves(x, y, dX, dY, BLOCK_UNITS)));
    }
    return false;
  }

  private anyPossible(minX: number, minY: number, maxX: number, maxY: number): boolean {
    const lastX = Math.floor(maxX / BLOCK_UNITS);
    const lastY = Math.floor(maxY / BLOCK_UNITS);
    for (let by = Math.floor(minY / BLOCK_UNITS); by <= lastY; by++) {
      for (let bx = Math.floor(minX / BLOCK_UNITS); bx <= lastX; bx++) {
        if (this.blockPossible(bx, by)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Whether any point on or above a block's ground can be in the terrain's shadow.
   * Never false when one is, but by a step right between two tiles, whose samples there differ only where they were filled for lack of data.
   */
  private blockPossible(bx: number, by: number): boolean {
    const key = blockKey(bx, by);
    let possible = this.possible.get(key);
    if (possible === undefined) {
      possible = this.findPossible(bx, by);
      this.possible.set(key, possible);
    }
    return possible;
  }

  private findPossible(bx: number, by: number): boolean {
    const { blocks, rise, blockM } = this;
    const lowestM = blocks.lowestM(bx, by);
    if (Number.isNaN(lowestM)) {
      return true;
    }
    // Within two blocks, terrain that is over the ray has climbed faster than the ray, so somewhere it's steeper.
    if (blocks.nearSlope(bx, by) / 10 / this.cellM > rise) {
      return true;
    }
    // Farther off, by how high it is: the points of the block, `s` to `s + blockM` along their rays,
    // are all within one block of where the middle's ray is halfway.
    const lastM = Math.min(this.maxLengthM, (blocks.highestM - lowestM - DEPTH_M) / rise);
    for (let s = 2 * blockM; s <= lastM; s += blockM) {
      const x = (bx + 0.5) * BLOCK_UNITS + (s + blockM / 2) * this.dX;
      const y = (by + 0.5) * BLOCK_UNITS + (s + blockM / 2) * this.dY;
      if (blocks.nearTopM(Math.floor(x / BLOCK_UNITS), Math.floor(y / BLOCK_UNITS)) > lowestM + DEPTH_M + s * rise) {
        return true;
      }
    }
    return false;
  }
}
