import type { LocalProjection } from "./projection";
import { SIDEWALK_SIDE_M, type RouteBounds } from "./route";
import { shadowDirection } from "./shadow";
import type { SunPosition } from "./sun";
import { gridToLat, gridToLng } from "./tiles";
import type { WalkGraph } from "./walkGraph";

/**
 * Which buildings and trees can shade a street that a walk can use.
 * A walk's area is a rectangle around both ends with wide margins,
 * but the routes within its detour stay in a much smaller, roughly elliptical part of it,
 * and take a while to get to its far side.
 */

/** Across the shadows, how wide each strip of a {@link StreetCover} is, in meters. */
const STRIP_M = 16;

/** Slack on every side of a shadow, in meters, over rounding, the shadow queries' own clearance, and the sides of sidewalks. */
const SLACK_M = 1 + SIDEWALK_SIDE_M;

/** The edges routes within `bounds` can take, and the fewest meters walked before each. */
export interface UsableEdges {
  edges: number[];
  earliestM: number[];
}

/** The {@link UsableEdges} of a search with these bounds: `findRoute` asks the shade of no other edge, nor of one sooner. */
export function usableEdges(graph: WalkGraph, bounds: RouteBounds): UsableEdges {
  const { fromStartM, toEndM, maxLengthM } = bounds;
  const usable: UsableEdges = { edges: [], earliestM: [] };
  for (let edge = 0; edge < graph.edgeA.length; edge++) {
    const a = graph.edgeA[edge] as number;
    const b = graph.edgeB[edge] as number;
    const lengthM = graph.edgeLengthM[edge] as number;
    let earliestM = Infinity;
    for (let way = 0; way < 2; way++) {
      const from = fromStartM[way === 0 ? a : b] as number;
      if (from + lengthM + (toEndM[way === 0 ? b : a] as number) <= maxLengthM) {
        earliestM = Math.min(earliestM, from);
      }
    }
    if (earliestM < Infinity) {
      usable.edges.push(edge);
      usable.earliestM.push(earliestM);
    }
  }
  return usable;
}

/** Edges' geometry in local meters, worked out once for the covers of every slice. */
export interface EdgePoints {
  /** `x, y` of every point, edge after edge. */
  points: Float64Array;
  /** Where each edge's points start in `points`, and where the last one's end. */
  starts: Uint32Array;
}

export function projectEdges(graph: WalkGraph, edges: readonly number[], projection: LocalProjection): EdgePoints {
  const starts = new Uint32Array(edges.length + 1);
  edges.forEach((edge, i) => {
    starts[i + 1] = (starts[i] as number) + (graph.edgeGeometry[edge]?.length ?? 0);
  });
  const points = new Float64Array(starts[edges.length] as number);
  edges.forEach((edge, i) => {
    const geometry = graph.edgeGeometry[edge] ?? [];
    const start = starts[i] as number;
    for (let p = 0; p + 1 < geometry.length; p += 2) {
      const [x, y] = projection.project(gridToLng(geometry[p] as number), gridToLat(geometry[p + 1] as number));
      points[start + p] = x;
      points[start + p + 1] = y;
    }
  });
  return { points, starts };
}

/**
 * The streets as seen along one sun's shadows: strips {@link STRIP_M} wide running along them,
 * each with how far along it the streets in it begin and end.
 * A shadow is a box along the strips, so it can only reach a street if it meets that range in one of its strips.
 */
export class StreetCover {
  private readonly ux: number;
  private readonly uy: number;
  private readonly firstStrip: number;
  /** Per strip, the least and greatest distance along the shadows of the streets in it. */
  private readonly minU: Float64Array;
  private readonly maxU: Float64Array;

  /** Covers those of the edges that `include` (given the position in the list `projectEdges` was given) keeps. */
  constructor(
    { points, starts }: EdgePoints,
    include: (i: number) => boolean,
    sun: SunPosition,
    /** The one the edges were projected with. */
    private readonly projection: LocalProjection,
  ) {
    [this.ux, this.uy] = shadowDirection(sun);
    // Per segment: its least and greatest distance along the shadows and across them.
    const spans: number[] = [];
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i + 1 < starts.length; i++) {
      if (!include(i)) {
        continue;
      }
      const start = starts[i] as number;
      const end = starts[i + 1] as number;
      let previousU = NaN;
      let previousV = NaN;
      for (let p = start; p + 1 < end; p += 2) {
        const x = points[p] as number;
        const y = points[p + 1] as number;
        const u = x * this.ux + y * this.uy;
        const v = y * this.ux - x * this.uy;
        if (p > start) {
          spans.push(Math.min(u, previousU), Math.max(u, previousU), Math.min(v, previousV), Math.max(v, previousV));
        }
        minV = Math.min(minV, v);
        maxV = Math.max(maxV, v);
        previousU = u;
        previousV = v;
      }
    }
    this.firstStrip = minV > maxV ? 0 : Math.floor(minV / STRIP_M);
    const strips = minV > maxV ? 0 : Math.floor(maxV / STRIP_M) - this.firstStrip + 1;
    this.minU = new Float64Array(strips).fill(Infinity);
    this.maxU = new Float64Array(strips).fill(-Infinity);
    for (let i = 0; i < spans.length; i += 4) {
      const last = Math.floor((spans[i + 3] as number) / STRIP_M) - this.firstStrip;
      for (let s = Math.floor((spans[i + 2] as number) / STRIP_M) - this.firstStrip; s <= last; s++) {
        this.minU[s] = Math.min(this.minU[s] as number, spans[i] as number);
        this.maxU[s] = Math.max(this.maxU[s] as number, spans[i + 1] as number);
      }
    }
  }

  /**
   * Whether the shadow of something inside the box (in degrees), up to `lengthM` long, may reach a covered street.
   * Never false when it does; it may be true when it doesn't.
   */
  reaches(west: number, south: number, east: number, north: number, lengthM: number): boolean {
    const { ux, uy, firstStrip, minU, maxU } = this;
    const [x0, y0] = this.projection.project(west, south);
    const [x1, y1] = this.projection.project(east, north);
    const x = (x0 + x1) / 2;
    const y = (y0 + y1) / 2;
    const halfX = (x1 - x0) / 2;
    const halfY = (y1 - y0) / 2;
    const u = x * ux + y * uy;
    const v = y * ux - x * uy;
    const halfU = halfX * Math.abs(ux) + halfY * Math.abs(uy) + SLACK_M;
    const halfV = halfY * Math.abs(ux) + halfX * Math.abs(uy) + SLACK_M;
    const last = Math.min(Math.floor((v + halfV) / STRIP_M) - firstStrip, minU.length - 1);
    for (let s = Math.max(Math.floor((v - halfV) / STRIP_M) - firstStrip, 0); s <= last; s++) {
      if ((minU[s] as number) <= u + halfU + lengthM && (maxU[s] as number) >= u - halfU) {
        return true;
      }
    }
    return false;
  }
}
