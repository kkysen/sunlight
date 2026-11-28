import { describe, expect, it } from "vitest";
import { createProjection } from "./projection";

describe("createProjection", () => {
  const projection = createProjection(13.4, 52.5);

  it("maps the reference point to the origin", () => {
    expect(projection.project(13.4, 52.5)).toEqual([0, 0]);
  });

  it("puts east at positive x and north at positive y", () => {
    const [x, y] = projection.project(13.401, 52.501);
    expect(x).toBeGreaterThan(0);
    expect(y).toBeGreaterThan(0);
  });

  it("measures a degree of latitude as about 111.2 km", () => {
    const [, y] = projection.project(13.4, 53.5);
    expect(y).toBeGreaterThan(111_000);
    expect(y).toBeLessThan(111_400);
  });

  it("shrinks longitude by the cosine of the latitude", () => {
    const [x] = projection.project(14.4, 52.5);
    expect(x / 111_195).toBeCloseTo(Math.cos((52.5 * Math.PI) / 180), 3);
  });

  it("round-trips through unproject", () => {
    const [x, y] = projection.project(13.42, 52.49);
    const [lng, lat] = projection.unproject(x, y);
    expect(lng).toBeCloseTo(13.42, 10);
    expect(lat).toBeCloseTo(52.49, 10);
  });
});
