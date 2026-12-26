// 地理坐标 / 投影 / 瓦片编号换算（无第三方依赖）

export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;
export const WGS84_A = 6378137.0;
export const WGS84_F = 1 / 298.257223563;
export const WGS84_E2 = WGS84_F * (2 - WGS84_F);
export const WGS84_B = WGS84_A * (1 - WGS84_F);
export const MERCATOR_MAX_LAT = 85.05112877980659;
/** Web Mercator 赤道半周长（EPSG:3857 的 x/y 范围） */
export const MERCATOR_HALF_WORLD = Math.PI * WGS84_A;
/** 赤道处 256px 瓦片 0 级分辨率（米/像素） */
export const MERCATOR_RES_Z0 = 2 * MERCATOR_HALF_WORLD / 256;

export type BBox = [number, number, number, number]; // [west, south, east, north]

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 经度纬度（度）→ 归一化 Web Mercator（x: 0..1 西→东，y: 0..1 北→南） */
export function lonLatToMercatorNorm(lon: number, lat: number): [number, number] {
  const la = clamp(lat, -MERCATOR_MAX_LAT, MERCATOR_MAX_LAT) * DEG2RAD;
  const x = (lon + 180) / 360;
  const y = (1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2;
  return [x, y];
}

/** 归一化 Web Mercator → 经度纬度（度） */
export function mercatorNormToLonLat(mx: number, my: number): [number, number] {
  const lon = mx * 360 - 180;
  const n = Math.PI * (1 - 2 * my);
  const lat = Math.atan(Math.sinh(n)) * RAD2DEG;
  return [lon, lat];
}

/** EPSG:3857 米 → 经度纬度（度） */
export function mercatorMetersToLonLat(x: number, y: number): [number, number] {
  return mercatorNormToLonLat(x / (2 * MERCATOR_HALF_WORLD) + 0.5, 0.5 - y / (2 * MERCATOR_HALF_WORLD));
}

/** 经度纬度（度）→ EPSG:3857 米 */
export function lonLatToMercatorMeters(lon: number, lat: number): [number, number] {
  const [mx, my] = lonLatToMercatorNorm(lon, lat);
  return [(mx - 0.5) * 2 * MERCATOR_HALF_WORLD, (0.5 - my) * 2 * MERCATOR_HALF_WORLD];
}

/** XYZ（y 自北向南）瓦片经纬度范围 */
export function xyzTileBounds(z: number, x: number, y: number): BBox {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const [, north] = mercatorNormToLonLat(x / n, y / n);
  const [, south] = mercatorNormToLonLat(x / n, (y + 1) / n);
  return [west, south, east, north];
}

/** XYZ 瓦片编号范围（与经纬度包围盒相交） */
export function xyzTileRange(z: number, bbox: BBox): { minX: number; maxX: number; minY: number; maxY: number } {
  const n = 2 ** z;
  const [w, s, e, nth] = bbox;
  const [mx0] = lonLatToMercatorNorm(w, 0);
  const [mx1] = lonLatToMercatorNorm(e, 0);
  const [, my0] = lonLatToMercatorNorm(0, nth);
  const [, my1] = lonLatToMercatorNorm(0, s);
  const eps = 1e-12;
  return {
    minX: clamp(Math.floor(mx0 * n), 0, n - 1),
    maxX: clamp(Math.floor((mx1 - eps) * n), 0, n - 1),
    minY: clamp(Math.floor(my0 * n), 0, n - 1),
    maxY: clamp(Math.floor((my1 - eps) * n), 0, n - 1),
  };
}

/** 经纬度 → XYZ 瓦片编号 */
export function xyzTileForLonLat(z: number, lon: number, lat: number): { x: number; y: number } {
  const n = 2 ** z;
  const [mx, my] = lonLatToMercatorNorm(lon, lat);
  return { x: clamp(Math.floor(mx * n), 0, n - 1), y: clamp(Math.floor(my * n), 0, n - 1) };
}

// ---------------------------------------------------------------------------
// 地理切片（EPSG:4326，quantized-mesh 使用）：第 z 级 2^(z+1) × 2^z 个瓦片，y 自南向北
// ---------------------------------------------------------------------------

export function geoLevelTiles(z: number): { nx: number; ny: number } {
  return { nx: 2 ** (z + 1), ny: 2 ** z };
}

export function geoTileBounds(z: number, x: number, y: number): BBox {
  const tileW = 180 / 2 ** z;
  const west = -180 + x * tileW;
  const south = -90 + y * tileW;
  return [west, south, west + tileW, south + tileW];
}

/** 地理切片中与经纬度包围盒相交的瓦片范围（y 自南向北） */
export function geoTileRange(z: number, bbox: BBox): { minX: number; maxX: number; minY: number; maxY: number } {
  const { nx, ny } = geoLevelTiles(z);
  const tileW = 180 / 2 ** z;
  const eps = 1e-12;
  const [w, s, e, nth] = bbox;
  return {
    minX: clamp(Math.floor((w + 180) / tileW), 0, nx - 1),
    maxX: clamp(Math.floor((e - eps + 180) / tileW), 0, nx - 1),
    minY: clamp(Math.floor((s + 90) / tileW), 0, ny - 1),
    maxY: clamp(Math.floor((nth - eps + 90) / tileW), 0, ny - 1),
  };
}

// ---------------------------------------------------------------------------
// ECEF / ENU
// ---------------------------------------------------------------------------

/** 经度纬度高度（度/米）→ WGS84 ECEF（米） */
export function lonLatToEcef(lon: number, lat: number, height = 0): [number, number, number] {
  const lam = lon * DEG2RAD;
  const phi = lat * DEG2RAD;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
  return [
    (N + height) * cosPhi * Math.cos(lam),
    (N + height) * cosPhi * Math.sin(lam),
    (N * (1 - WGS84_E2) + height) * sinPhi,
  ];
}

/** ECEF → 经度纬度高度 */
export function ecefToLonLat(x: number, y: number, z: number): [number, number, number] {
  const lon = Math.atan2(y, x) * RAD2DEG;
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  for (let i = 0; i < 5; i++) {
    const sinPhi = Math.sin(lat * DEG2RAD);
    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
    lat = Math.atan2(z + WGS84_E2 * N * sinPhi, p) * RAD2DEG;
  }
  const phi = lat * DEG2RAD;
  const sinPhi = Math.sin(phi);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinPhi * sinPhi);
  const h = p / Math.cos(phi) - N;
  return [lon, lat, h];
}

export interface EnuBasis {
  east: [number, number, number];
  north: [number, number, number];
  up: [number, number, number];
}

/** 站心 ENU 基向量（ECEF 表达） */
export function enuBasis(lon: number, lat: number): EnuBasis {
  const lam = lon * DEG2RAD;
  const phi = lat * DEG2RAD;
  const sl = Math.sin(lam), cl = Math.cos(lam);
  const sp = Math.sin(phi), cp = Math.cos(phi);
  return {
    east: [-sl, cl, 0],
    north: [-sp * cl, -sp * sl, cp],
    up: [cp * cl, cp * sl, sp],
  };
}

/** 局部 ENU（东,北,上）→ ECEF 相对偏移 */
export function enuToEcefOffset(e: number, n: number, u: number, basis: EnuBasis): [number, number, number] {
  return [
    e * basis.east[0] + n * basis.north[0] + u * basis.up[0],
    e * basis.east[1] + n * basis.north[1] + u * basis.up[1],
    e * basis.east[2] + n * basis.north[2] + u * basis.up[2],
  ];
}

export function vecSub(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function vecLen(a: [number, number, number]): number {
  return Math.hypot(a[0], a[1], a[2]);
}

/** 角度制距离（米，球面近似），用于校验 */
export function haversineMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const R = 6371008.8;
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
