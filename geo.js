// Pure geometry and sun/shadow math. No DOM, no map, no app state.
// SunCalc comes from the CDN script global.

// The map uses 5 m when it knows neither height nor number of floors. Give such buildings the
// median height of the nearest known ones. Checked against official heights in Paris, this halves
// the average error from 12 m to 6 m. Small buildings are often sheds or garages, so they stay low.
const UNKNOWN_HEIGHT_M = 5;
const SHED_MAX_M2 = 50;
const NEIGHBOR_REACH_M = 100;
const NEIGHBOR_COUNT = 20;
const NEIGHBOR_MIN = 3;

export function estimateHeights(all, mPerDegLng) {
  const known = new Map(); // grid cell -> buildings, with cells as wide as the reach
  const unknown = [];
  for (const b of all) {
    if (ringArea(b.poly[0], mPerDegLng * 111320) < SHED_MAX_M2) continue;
    const x = (b.box.w + b.box.e) / 2 * mPerDegLng, y = (b.box.s + b.box.n) / 2 * 111320;
    const cx = Math.floor(x / NEIGHBOR_REACH_M), cy = Math.floor(y / NEIGHBOR_REACH_M);
    if (b.height === UNKNOWN_HEIGHT_M) {
      unknown.push({ b, x, y, cx, cy });
    } else {
      const key = `${cx},${cy}`;
      if (!known.has(key)) known.set(key, []);
      known.get(key).push({ x, y, height: b.height });
    }
  }
  for (const { b, x, y, cx, cy } of unknown) {
    const near = [];
    for (let i = cx - 1; i <= cx + 1; i++) {
      for (let j = cy - 1; j <= cy + 1; j++) {
        for (const k of known.get(`${i},${j}`) ?? []) {
          const dist = Math.hypot(k.x - x, k.y - y);
          if (dist <= NEIGHBOR_REACH_M) near.push({ dist, height: k.height });
        }
      }
    }
    if (near.length < NEIGHBOR_MIN) continue;
    const heights = near.sort((p, q) => p.dist - q.dist).slice(0, NEIGHBOR_COUNT)
      .map(k => k.height).sort((p, q) => p - q);
    b.height = heights[heights.length >> 1];
  }
}

// In square degrees, or in m² with the scale given. Without a scale, the sign tells the
// direction: positive is counterclockwise.
export function ringArea(ring, scale) {
  const [ox, oy] = ring[0]; // relative to the first corner, to keep precision
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += (ring[j][0] - ox) * (ring[i][1] - oy) - (ring[i][0] - ox) * (ring[j][1] - oy);
  }
  return scale ? Math.abs(area / 2) * scale : area / 2;
}

export function buildingHeight(b) {
  // Note: `?? 10` could never apply — undefined * 3.5 is NaN, not nullish.
  // Fall back to the same unknown height the map tiles use, so estimateHeights
  // can replace it with the neighbor median instead of propagating NaN.
  const h = parseFloat(
    b.properties?.render_height ??
    b.properties?.height ??
    (b.properties?.['building:levels'] * 3.5)
  );
  return Number.isFinite(h) ? h : UNKNOWN_HEIGHT_M;
}

// Shadow offset in degrees per meter of building height, or null when the sun is down.
export const MAX_SHADOW_RATIO = 15; // longest shadow, as a multiple of building height
export function shadowOffset(date, lat, lng) {
  const sun = SunCalc.getPosition(date, lat, lng);
  if (sun.altitude <= 0.01) return null;
  const len = Math.min(1 / Math.tan(sun.altitude), MAX_SHADOW_RATIO);
  return {
    sun, len,
    dx: (len * Math.sin(sun.azimuth)) / (111320 * Math.cos(lat * Math.PI / 180)),
    dy: (len * Math.cos(sun.azimuth)) / 111320
  };
}

// Does bbox a fully contain bbox b?
export function covers(a, b) {
  return a.s <= b.s && a.w <= b.w && a.n >= b.n && a.e >= b.e;
}

export function distanceM(a, b) {
  return Math.hypot((a[0] - b[0]) * 111320 * Math.cos(a[1] * Math.PI / 180), (a[1] - b[1]) * 111320);
}

export function pointsAround([lng, lat], radiusM, count) {
  const dLat = radiusM / 111320;
  const dLng = radiusM / (111320 * Math.cos(lat * Math.PI / 180));
  return Array.from({ length: count }, (_, i) => {
    const rad = i * 2 * Math.PI / count;
    return [lng + dLng * Math.sin(rad), lat + dLat * Math.cos(rad)];
  });
}

export function pointInPolygon(pt, [outer, ...courtyards]) {
  return pointInRing(pt, outer) && !courtyards.some(ring => pointInRing(pt, ring));
}

export function lineCrossesRing(a, b, ring) {
  const side = (p, q, r) => (q[0]-p[0])*(r[1]-p[1]) - (q[1]-p[1])*(r[0]-p[0]) > 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const c = ring[j], d = ring[i];
    if (side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b)) return true;
  }
  return false;
}

export function ringBox(ring) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of ring) {
    if (x < w) w = x;
    if (x > e) e = x;
    if (y < s) s = y;
    if (y > n) n = y;
  }
  return { w, s, e, n };
}

// Ray-casting point-in-polygon
export function pointInRing(pt, ring) {
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Terrace exposure from per-point states: 'building' (shaded by a building),
// 'tree' (under a tree crown) or 'open' (clear line to the sun).
// Building-shaded points don't count; of the rest, at least half under trees
// means 'dappled' (a tie counts as dappled), otherwise 'sunny' — a single
// sunlit corner shouldn't flip a mostly shaded terrace to 'sunny'.
// Buildings blocking every point means 'shady'.
// Pure so the rule is unit-tested (tools/smoke.js); app.js maps points to states.
export function classifyExposure(states) {
  const open = states.filter(s => s !== 'building');
  if (open.length === 0) return 'shady';
  const tree = open.filter(s => s === 'tree').length;
  return tree * 2 >= open.length ? 'dappled' : 'sunny';
}
