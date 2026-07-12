// hexwar/core/contours.js
// Continuous, never-crossing contour ("iso") lines for elevation maps.
//
// Construction: every tile gets an inner polygon inset by `inset` from each
// of its edges — that inner region stays reserved for pieces. The strip left
// between two adjacent tiles' inner polygons along their shared edge is that
// edge's "box", 2·inset deep. At every map vertex the inner-polygon corners
// of the tiles meeting there span a small triangle (sides exactly 2·inset on
// a regular hex grid) where lines change direction.
//
// A contour exists at every half-integer level c: it separates tiles with
// elevation < c from tiles with elevation > c. Along each edge whose two
// tiles straddle c, the contour runs lengthwise through the box, placed
// across the box's depth at the fraction (c - low) / (high - low) — so a
// 1-step edge carries one line on the edge itself, and a tall cliff fans
// into an evenly spaced band. At vertices, contours connect between boxes
// through the triangle. Cap positions are ordered by level on every box
// cross-section and pairings at a vertex nest by construction, so no two
// contours can ever cross. Contours that reach the map boundary end by
// fanning into the boundary vertex itself.
//
// buildContours(map, getElev, opts) -> [{ level, points, closed }]
// The static geometry (inner corners, boxes, vertex rings) is cached per
// (map, inset), so re-running with new elevations — the editor sculpts every
// frame — only pays for the level sweep.

const geometryCache = new WeakMap(); // map -> { inset, geo }

const vkey = p => p[0] + '|' + p[1];

function lineIntersect(p, d, q, e) {
  const denom = d[0] * e[1] - d[1] * e[0];
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / denom;
  return [p[0] + d[0] * t, p[1] + d[1] * t];
}

/** Inner corner of `poly` at index i: the corner pushed inward so that it is
 *  `inset` away from both incident edges. Clamped toward the corner so spiky
 *  cells keep a usable middle. */
function innerCorner(poly, i, inset, orient, center) {
  const n = poly.length;
  const prev = poly[(i + n - 1) % n], cur = poly[i], next = poly[(i + 1) % n];
  const inward = (a, b) => {
    let dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len; dy /= len;
    return orient > 0 ? [-dy, dx] : [dy, -dx]; // left/right of the edge
  };
  const n1 = inward(prev, cur), n2 = inward(cur, next);
  const d1 = [cur[0] - prev[0], cur[1] - prev[1]];
  const d2 = [next[0] - cur[0], next[1] - cur[1]];
  let ic = lineIntersect(
    [prev[0] + n1[0] * inset, prev[1] + n1[1] * inset], d1,
    [cur[0] + n2[0] * inset, cur[1] + n2[1] * inset], d2
  );
  if (!ic) {
    const bx = n1[0] + n2[0], by = n1[1] + n2[1];
    const bl = Math.hypot(bx, by) || 1;
    ic = [cur[0] + bx / bl * inset, cur[1] + by / bl * inset];
  }
  // clamp: never push past 60% of the way to the tile center
  const ox = ic[0] - cur[0], oy = ic[1] - cur[1];
  const off = Math.hypot(ox, oy);
  const maxOff = Math.hypot(center[0] - cur[0], center[1] - cur[1]) * 0.6;
  if (off > maxOff && off > 0) {
    return [cur[0] + ox / off * maxOff, cur[1] + oy / off * maxOff];
  }
  return ic;
}

/** Cyclically group consecutive polygon vertices closer than minLen.
 *  Returns { rep: [[x,y],...], repOf: [cornerIdx -> rep index] }. */
function dedupCorners(poly, minLen) {
  const n = poly.length;
  const groups = []; // arrays of corner indices
  let cur = [0];
  for (let i = 1; i < n; i++) {
    const p = poly[cur[0]], q = poly[i];
    if (Math.hypot(q[0] - p[0], q[1] - p[1]) < minLen) cur.push(i);
    else { groups.push(cur); cur = [i]; }
  }
  groups.push(cur);
  if (groups.length > 1) {
    // wrap-around: last group within minLen of the first
    const p = poly[groups[0][0]], q = poly[groups[groups.length - 1][0]];
    if (Math.hypot(q[0] - p[0], q[1] - p[1]) < minLen) {
      groups[0].push(...groups.pop());
    }
  }
  const rep = groups.map(g => {
    let x = 0, y = 0;
    for (const i of g) { x += poly[i][0]; y += poly[i][1]; }
    return [x / g.length, y / g.length];
  });
  const repOf = new Array(n);
  groups.forEach((g, gi) => { for (const i of g) repOf[i] = gi; });
  return { rep, repOf };
}

function buildGeometry(map, inset) {
  // -- inner corners, per tile per corner index ----------------------------
  // Near-coincident corners (tiny Voronoi edges) are collapsed first: the
  // inner corner is computed on the deduplicated polygon, so all boxes
  // meeting at a degenerate corner share one sane tile-side anchor.
  const inner = new Array(map.size);       // tileId -> [innerCorner,...]
  const cornerIdx = new Array(map.size);   // tileId -> Map vkey -> corner index
  for (const t of map.tiles) {
    const poly = t.polygon, n = poly.length;
    const { rep, repOf } = dedupCorners(poly, inset * 2);
    let sa = 0;
    for (let i = 0; i < rep.length; i++) {
      const [x1, y1] = rep[i], [x2, y2] = rep[(i + 1) % rep.length];
      sa += x1 * y2 - x2 * y1;
    }
    const orient = sa > 0 ? 1 : -1;
    const repInner = rep.length >= 3
      ? rep.map((_, i) => innerCorner(rep, i, inset, orient, t.center))
      : rep.map(() => [t.center[0], t.center[1]]);
    inner[t.id] = poly.map((_, i) => repInner[repOf[i]]);
    cornerIdx[t.id] = new Map(poly.map((p, i) => [vkey(p), i]));
  }

  // -- raw vertices: which tiles meet at each polygon corner ---------------
  const raw = new Map(); // vkey -> { pos, tiles: [tileId,...] }
  for (const t of map.tiles) {
    for (const p of t.polygon) {
      const k = vkey(p);
      let v = raw.get(k);
      if (!raw.has(k)) raw.set(k, v = { pos: p, tiles: [] });
      if (!v.tiles.includes(t.id)) v.tiles.push(t.id);
    }
  }

  // -- edges: endpoints and cap segments ------------------------------------
  // cap at an endpoint = [inner corner of tile a, inner corner of tile b];
  // a contour at fraction t across the box hits the cap at lerp(capA, capB, t).
  const edges = [];
  const edgeIdxOf = new Map(); // "a|b" (a<b) -> edge index
  for (const [a, b] of map.allEdges()) {
    const [p1, p2] = map.sharedEdge(a, b);
    const rk1 = vkey(p1), rk2 = vkey(p2);
    if (!raw.has(rk1) || !raw.has(rk2)) continue; // synthesized fallback edge
    const caps = {};
    for (const k of [rk1, rk2]) {
      const ia = cornerIdx[a].get(k), ib = cornerIdx[b].get(k);
      if (ia === undefined || ib === undefined) { caps[k] = null; continue; }
      caps[k] = { a: inner[a][ia], b: inner[b][ib] };
    }
    if (!caps[rk1] || !caps[rk2]) continue;
    edgeIdxOf.set(`${a}|${b}`, edges.length);
    edges.push({ a, b, rk1, rk2, p1, p2, caps });
  }

  // -- contract degenerate boxes --------------------------------------------
  // An edge much shorter than its box is deep (tiny Voronoi slivers) has no
  // room for lengthwise lines — its caps would overlap or invert. Contract
  // such edges: their endpoints merge into one vertex whose ring simply
  // holds all surrounding tiles, and the run pairing below routes contours
  // straight through. Union-find over raw vertex keys.
  const parent = new Map();
  const find = k => {
    let r = k;
    while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r);
    parent.set(k, r);
    return r;
  };
  for (const k of raw.keys()) parent.set(k, k);
  const capMid = c => [(c.a[0] + c.b[0]) / 2, (c.a[1] + c.b[1]) / 2];
  for (const e of edges) {
    const len = Math.hypot(e.p2[0] - e.p1[0], e.p2[1] - e.p1[1]);
    // inverted box: cap midpoints out of order along the edge axis
    const m1 = capMid(e.caps[e.rk1]), m2 = capMid(e.caps[e.rk2]);
    const along = ((m2[0] - m1[0]) * (e.p2[0] - e.p1[0]) + (m2[1] - m1[1]) * (e.p2[1] - e.p1[1])) / (len || 1);
    if (len < inset * 2 || along < inset * 0.5) {
      parent.set(find(e.rk1), find(e.rk2));
    }
  }

  // -- clustered vertices: ring of tiles + edge slot between neighbors -----
  const vertices = new Map(); // clusterKey -> { pos, tiles, slots }
  for (const [k, v] of raw) {
    const ck = find(k);
    let c = vertices.get(ck);
    if (!c) vertices.set(ck, c = { pos: [0, 0], n: 0, tiles: [] });
    c.pos[0] += v.pos[0]; c.pos[1] += v.pos[1]; c.n++;
    for (const t of v.tiles) if (!c.tiles.includes(t)) c.tiles.push(t);
  }
  for (const c of vertices.values()) { c.pos[0] /= c.n; c.pos[1] /= c.n; }

  for (const e of edges) {
    e.k1 = find(e.rk1);
    e.k2 = find(e.rk2);
    e.caps[e.k1] = e.caps[e.rk1];
    e.caps[e.k2] = e.caps[e.rk2]; // k2 last: for contracted edges both map to rk2's cap
    e.contracted = e.k1 === e.k2;
  }

  for (const [k, v] of vertices) {
    v.tiles.sort((t1, t2) => {
      const c1 = map.tile(t1).center, c2 = map.tile(t2).center;
      return Math.atan2(c1[1] - v.pos[1], c1[0] - v.pos[0])
           - Math.atan2(c2[1] - v.pos[1], c2[0] - v.pos[0]);
    });
    const n = v.tiles.length;
    v.slots = new Array(n).fill(-1); // slots[i] sits between tiles[i] and tiles[i+1 mod n]
    if (n < 2) continue;
    for (let i = 0; i < n; i++) {
      const t1 = v.tiles[i], t2 = v.tiles[(i + 1) % n];
      if (n === 2 && i === 1) break; // one shared edge at most between 2 tiles
      const ei = edgeIdxOf.get(t1 < t2 ? `${t1}|${t2}` : `${t2}|${t1}`);
      if (ei === undefined) continue;
      const e = edges[ei];
      if (!e.contracted && (e.k1 === k || e.k2 === k)) v.slots[i] = ei;
    }
  }

  return { edges, vertices };
}

function getGeometry(map, inset) {
  const hit = geometryCache.get(map);
  if (hit && hit.inset === inset) return hit.geo;
  const geo = buildGeometry(map, inset);
  geometryCache.set(map, { inset, geo });
  return geo;
}

const lerp2 = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

/**
 * Build the full contour line set for the map's current elevations.
 * Returns [{ level, points: [[x,y],...], closed }] in world coordinates.
 * `fanOut`: contours that end at the map boundary run into the boundary
 * vertex itself (a fan when several levels share the cliff).
 */
export function buildContours(map, getElev, { inset = 5, fanOut = true } = {}) {
  const geo = getGeometry(map, inset);
  const elev = new Array(map.size);
  let lo = Infinity, hi = -Infinity;
  for (const t of map.tiles) {
    const e = getElev(t.id);
    elev[t.id] = e;
    if (e < lo) lo = e;
    if (e > hi) hi = e;
  }
  const paths = [];
  if (!(hi > lo)) return paths;

  for (let m = Math.floor(lo); m < hi; m++) {
    const c = m + 0.5;

    // -- crossing edges: cap points at both ends ---------------------------
    const cross = new Map(); // edgeIdx -> { pts: { [vertexKey]: point } }
    geo.edges.forEach((e, ei) => {
      if (e.contracted) return;
      const ha = elev[e.a], hb = elev[e.b];
      if ((ha < c) === (hb < c)) return;
      const t = (c - ha) / (hb - ha);
      cross.set(ei, {
        pts: {
          [e.k1]: lerp2(e.caps[e.k1].a, e.caps[e.k1].b, t),
          [e.k2]: lerp2(e.caps[e.k2].a, e.caps[e.k2].b, t)
        }
      });
    });
    if (!cross.size) continue;

    // -- vertex connections: pair the crossings bounding each run of tiles
    //    above c (runs broken by a missing slot end at the vertex instead) --
    const link = new Map(); // `${edgeIdx}@${vkey}` -> otherEdgeIdx
    for (const [k, v] of geo.vertices) {
      const n = v.tiles.length;
      if (n < 3) continue;
      const above = v.tiles.map(t => elev[t] > c);
      if (above.every(x => x) || above.every(x => !x)) continue;
      for (let i = 0; i < n; i++) {
        // start of a run of above-tiles?
        if (!above[i] || above[(i + n - 1) % n]) continue;
        let j = i; // last tile of the run
        while (above[(j + 1) % n]) j = (j + 1) % n;
        const sIn = v.slots[(i + n - 1) % n], sOut = v.slots[j];
        if (sIn === -1 || sOut === -1 || sIn === sOut) continue;
        if (!cross.has(sIn) || !cross.has(sOut)) continue;
        link.set(`${sIn}@${k}`, sOut);
        link.set(`${sOut}@${k}`, sIn);
      }
    }

    // -- chain crossings into continuous paths -----------------------------
    const visited = new Set();
    const walk = (startEdge, startKey) => {
      // walk from (edge, entry vertex) appending cap points until the path
      // ends or closes
      const pts = [];
      let ei = startEdge, entry = startKey;
      for (;;) {
        visited.add(ei);
        const e = geo.edges[ei], cr = cross.get(ei);
        const exit = e.k1 === entry ? e.k2 : e.k1;
        pts.push(cr.pts[entry], cr.pts[exit]);
        const next = link.get(`${ei}@${exit}`);
        if (next === undefined) return { pts, closed: false, endKey: exit };
        if (next === startEdge && exit === startKey) return { pts, closed: true };
        ei = next; entry = exit;
      }
    };

    // open paths first, walked from an open end so they come out in one
    // piece; whatever remains unvisited afterwards must be closed loops
    for (const [ei] of cross) {
      const e = geo.edges[ei];
      let startKey = null;
      if (!link.has(`${ei}@${e.k1}`)) startKey = e.k1;
      else if (!link.has(`${ei}@${e.k2}`)) startKey = e.k2;
      if (startKey === null || visited.has(ei)) continue;
      const { pts, endKey } = walk(ei, startKey);
      if (fanOut) {
        pts.unshift(geo.vertices.get(startKey).pos);
        if (endKey) pts.push(geo.vertices.get(endKey).pos);
      }
      paths.push({ level: c, points: pts, closed: false });
    }
    for (const [ei] of cross) {
      if (visited.has(ei)) continue;
      const { pts } = walk(ei, geo.edges[ei].k1);
      paths.push({ level: c, points: pts, closed: true });
    }
  }
  return paths;
}

/**
 * Trace one contour path into `ctx` (caller sets stroke style and calls
 * stroke()). `toScreen` maps world -> screen. style 'straight' draws the
 * exact polyline (version A: parallel runs in edge boxes, direction changes
 * inside vertex triangles); 'curved' rounds every corner with quadratic
 * segments through edge midpoints, staying inside the boxes and triangles so
 * paths still never cross.
 */
export function traceContourPath(ctx, points, closed, style, toScreen) {
  if (points.length < 2) return;
  const pts = points.map(toScreen);
  ctx.beginPath();
  if (style === 'straight' || pts.length === 2) {
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    if (closed) ctx.closePath();
    return;
  }
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const n = pts.length;
  if (closed) {
    let m = mid(pts[n - 1], pts[0]);
    ctx.moveTo(m[0], m[1]);
    for (let i = 0; i < n; i++) {
      m = mid(pts[i], pts[(i + 1) % n]);
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], m[0], m[1]);
    }
    ctx.closePath();
  } else {
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < n - 1; i++) {
      const m = mid(pts[i], pts[i + 1]);
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], m[0], m[1]);
    }
    ctx.lineTo(pts[n - 1][0], pts[n - 1][1]);
  }
}

/** Sensible default inset (box half-depth) for a map: ~1/5 of a cell inradius. */
export function defaultInset(map) {
  if (map.kind === 'hex') return map.meta.hexSize * 0.2;
  return (map.meta.radius || 300) / Math.sqrt(map.size || 100) * 0.2;
}
