import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEG2RAD,
  ecefToLonLat,
  enuBasis,
  geoTileBounds,
  geoTileRange,
  lonLatToEcef,
  lonLatToMercatorMeters,
  mercatorMetersToLonLat,
  xyzTileBounds,
  xyzTileForLonLat,
  xyzTileRange,
  type BBox,
} from "../src/core/geo.js";

const near = (a: number, b: number, eps = 1e-6): void => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b} (eps=${eps})`);

test("墨卡托投影往返精度", () => {
  for (const [lon, lat] of [[116.39, 39.9], [-73.98, 40.75], [0, 0], [151.2, -33.86], [179.9, 84.5]] as const) {
    const [x, y] = lonLatToMercatorMeters(lon, lat);
    const [lon2, lat2] = mercatorMetersToLonLat(x, y);
    near(lon2, lon, 1e-9);
    near(lat2, lat, 1e-9);
  }
});

test("ECEF 与经纬高往返（含高度）", () => {
  const cases: Array<[number, number, number]> = [
    [116.39, 39.9, 50],
    [0, 0, 0],
    [-122.4, 37.8, 1200],
    [151.2, -33.86, -30],
  ];
  for (const [lon, lat, h] of cases) {
    const [x, y, z] = lonLatToEcef(lon, lat, h);
    const [lon2, lat2, h2] = ecefToLonLat(x, y, z);
    near(lon2, lon, 1e-7);
    near(lat2, lat, 1e-7);
    near(h2, h, 1e-3);
  }
});

test("赤道半径量级正确", () => {
  const [x, y, z] = lonLatToEcef(0, 0, 0);
  near(x, 6378137, 1e-6);
  near(y, 0, 1e-6);
  near(z, 0, 1e-6);
});

test("ENU 基向量正交且右手系", () => {
  const { east, north, up } = enuBasis(116.39, 39.9);
  const dot = (a: number[], b: number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  near(dot(east, north), 0, 1e-9);
  near(dot(east, up), 0, 1e-9);
  near(dot(north, up), 0, 1e-9);
  for (const v of [east, north, up]) near(Math.hypot(v[0]!, v[1]!, v[2]!), 1, 1e-9);
  // east × north = up
  const cx = east[1]! * north[2]! - east[2]! * north[1]!;
  const cy = east[2]! * north[0]! - east[0]! * north[2]!;
  const cz = east[0]! * north[1]! - east[1]! * north[0]!;
  near(dot([cx, cy, cz], up), 1, 1e-9);
});

test("XYZ 瓦片边界与经纬度定位一致", () => {
  const bbox: BBox = [116.0, 39.7, 116.5, 40.2];
  const z = 12;
  const { x, y } = xyzTileForLonLat(z, 116.25, 39.95);
  const [w, s, e, n] = xyzTileBounds(z, x, y);
  assert.ok(w <= 116.25 && 116.25 <= e);
  assert.ok(s <= 39.95 && 39.95 <= n);
  const r = xyzTileRange(z, bbox);
  assert.ok(r.minX <= x && x <= r.maxX);
  assert.ok(r.minY <= y && y <= r.maxY);
});

test("Geographic TMS 瓦片范围与 range 正确", () => {
  const bbox: BBox = [116.0, 39.7, 116.5, 40.2];
  for (const z of [0, 2, 8]) {
    const r = geoTileRange(z, bbox);
    const { nx, ny } = { nx: 2 ** (z + 1), ny: 2 ** z };
    assert.ok(r.minX >= 0 && r.maxX < nx, `z=${z} x 范围合法`);
    assert.ok(r.minY >= 0 && r.maxY < ny, `z=${z} y 范围合法`);
    for (let x = r.minX; x <= r.maxX; x++) {
      const b = geoTileBounds(z, x, r.minY);
      assert.ok(b[0] < bbox[2] && b[2] > bbox[0], "x 方向相交");
    }
    const b = geoTileBounds(z, r.minX, r.minY);
    assert.ok(b[0] <= bbox[0] + 1e-9 && b[1] <= bbox[1] + 1e-9, "覆盖西南角");
  }
});

test("度弧度常量", () => {
  near(Math.PI / DEG2RAD, 180, 1e-9);
});
