// hexwar/core/iso3d.js
// Isometric (axonometric) projection and scene building for elevation tile
// maps. Pure geometry — no canvas calls. A page builds a scene each frame,
// walks scene.order back-to-front (painter's algorithm) drawing wall quads
// then top faces, and overlays whatever it likes; pick() inverts the
// projection for mouse interaction.
//
// Projection: rotate the map in the ground plane by `rotation`, squash the
// rotated y by `tilt` (1 = top-down, ~0.5 = classic isometric), then shift
// up by elevation · zStep. All knobs are plain numbers so UIs can expose
// sliders for every one of them.

export function makeIsoView({ rotation = -0.5, tilt = 0.55, zStep = 9, lightAngle = -2.4 } = {}) {
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const rot = p => [p[0] * cos - p[1] * sin, p[0] * sin + p[1] * cos];
  const project = (p, z) => {
    const r = rot(p);
    return [r[0], r[1] * tilt - z * zStep];
  };
  return { rotation, tilt, zStep, lightAngle, rot, project };
}

/** Facet brightness in [0,1] from its outward normal's world azimuth. */
function facetShade(view, nx, ny) {
  const az = Math.atan2(ny, nx) + view.rotation;
  return 0.5 + 0.5 * Math.cos(az - view.lightAngle);
}

function pointInPoly(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > pt[1]) !== (yj > pt[1]) &&
        pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Build the drawable scene. getElev(tileId) -> number (integer levels).
 * Returns {
 *   order:  tile ids back-to-front,
 *   tiles:  Map id -> { top, zTop, walls: [{ poly, shade, strata: [[p,q,level],...] }] },
 *   zBase, bounds: [minX, minY, maxX, maxY],
 *   pick(isoPt) -> tileId | -1
 * }
 * All coordinates are projected ("iso space"); pages apply their own
 * pan/zoom on top.
 */
export function buildIsoScene(map, getElev, view, { skirt = 0.8, strata = true } = {}) {
  let lo = Infinity;
  for (const t of map.tiles) lo = Math.min(lo, getElev(t.id));
  const zBase = lo - skirt;

  const order = map.tiles.map(t => t.id)
    .sort((a, b) => view.rot(map.tile(a).center)[1] - view.rot(map.tile(b).center)[1]);

  const tiles = new Map();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = p => {
    if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
  };

  for (const t of map.tiles) {
    const zTop = getElev(t.id);
    const poly = t.polygon, n = poly.length;
    let sa = 0;
    for (let i = 0; i < n; i++) {
      const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % n];
      sa += x1 * y2 - x2 * y1;
    }
    const orient = sa > 0 ? 1 : -1;

    const top = poly.map(p => view.project(p, zTop));
    top.forEach(grow);
    grow(view.project(poly[0], zBase));

    const walls = [];
    for (let i = 0; i < n; i++) {
      const p1 = poly[i], p2 = poly[(i + 1) % n];
      let nx = (p2[1] - p1[1]) * orient, ny = -(p2[0] - p1[0]) * orient; // outward
      // wall is visible when its outward normal faces the viewer (screen +y)
      const ry = nx * Math.sin(view.rotation) + ny * Math.cos(view.rotation);
      if (ry <= 0) continue;
      const t1 = top[i], t2 = top[(i + 1) % n];
      const b1 = view.project(p1, zBase), b2 = view.project(p2, zBase);
      const len = Math.hypot(nx, ny) || 1;
      const wall = { poly: [t1, t2, b2, b1], shade: facetShade(view, nx / len, ny / len), strata: [] };
      if (strata && zTop - zBase > 1) {
        for (let k = Math.ceil(zBase); k < zTop; k++) {
          const f = (zTop - k) / (zTop - zBase);
          wall.strata.push([
            [t1[0] + (b1[0] - t1[0]) * f, t1[1] + (b1[1] - t1[1]) * f],
            [t2[0] + (b2[0] - t2[0]) * f, t2[1] + (b2[1] - t2[1]) * f],
            k
          ]);
        }
      }
      walls.push(wall);
    }
    tiles.set(t.id, { top, zTop, walls });
  }

  const pick = pt => {
    for (let i = order.length - 1; i >= 0; i--) {
      const entry = tiles.get(order[i]);
      if (pointInPoly(pt, entry.top)) return order[i];
      for (const w of entry.walls) if (pointInPoly(pt, w.poly)) return order[i];
    }
    return -1;
  };

  return { order, tiles, zBase, bounds: [minX, minY, maxX, maxY], pick };
}

/**
 * Low-poly cylinder for a piece standing on a tile: an n-sided prism with
 * flat-shaded side facets and a polygonal top. center/radius in world units,
 * zBottom/height in elevation levels. Returns { top, facets: [{poly, shade}],
 * topCenter } in iso space.
 */
export function buildCylinder(view, center, zBottom, radius, height, sides = 8) {
  const ring = [];
  for (let i = 0; i < sides; i++) {
    const a = (i + 0.5) / sides * Math.PI * 2;
    ring.push([center[0] + Math.cos(a) * radius, center[1] + Math.sin(a) * radius]);
  }
  const zTop = zBottom + height;
  const top = ring.map(p => view.project(p, zTop));
  const bottom = ring.map(p => view.project(p, zBottom));
  const facets = [];
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const mx = (ring[i][0] + ring[j][0]) / 2 - center[0];
    const my = (ring[i][1] + ring[j][1]) / 2 - center[1];
    const ry = mx * Math.sin(view.rotation) + my * Math.cos(view.rotation);
    if (ry <= 0) continue;
    const len = Math.hypot(mx, my) || 1;
    facets.push({
      poly: [top[i], top[j], bottom[j], bottom[i]],
      shade: facetShade(view, mx / len, my / len)
    });
  }
  return { top, facets, topCenter: view.project(center, zTop) };
}
