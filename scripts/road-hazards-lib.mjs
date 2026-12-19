// scripts/road-hazards-lib.mjs - pure functions of the road hazards extractor (no database, no network, no osmium calls).
// Input: lines of `osmium export -f geojsonseq --geometry-types=linestring -u type_id` (one GeoJSON Feature per line; the `id` is w123, `properties` are the OSM tags).
// No external geo library: simplification (Douglas-Peucker) and distances are small planar computations. Shared helpers (region index, line reader) come from pet-places-lib.mjs.
// Data: (c) OpenStreetMap contributors, ODbL - the output is a derived database.
import { osmRef, SOURCE_NOTE } from './pet-places-lib.mjs';

export { SOURCE_NOTE };
export const ROAD_HAZARD_KINDS = ['motorway', 'motorroad', 'crossing'];
export const ROAD_HAZARD_REF_RE = /^w[1-9][0-9]*(#[1-9][0-9]*)?$/;
export const KIND_LABELS = { motorway: 'Motorway', motorroad: 'Motorroad', crossing: 'Pedestrian crossing (bridge, underpass)' };

/**
 * Validates one country file ({ version, country, extractDate, source, lines: [[ref, kind, [[lon, lat], ...]], ...] }).
 * @returns the validated data; throws on any problem
 */
export function validateRoadHazardFile(data, countryId, { kinds = ROAD_HAZARD_KINDS, maxVertices } = {}) {
  const label = `data/road-hazards/${countryId}.json`;
  const fail = (m) => { throw new Error(`${label}: ${m}`); };
  if (data === null || typeof data !== 'object' || Array.isArray(data)) fail('the object is missing');
  if (!Number.isInteger(data.version) || data.version < 1) fail('"version" must be a positive integer');
  if (data.country !== countryId) fail(`"country" (${data.country}) does not match the file name`);
  if (typeof data.source !== 'string' || data.source === '') fail('"source" must be a string');
  if (typeof data.extractDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.extractDate)) fail('"extractDate" must be a YYYY-MM-DD string');
  if (!Array.isArray(data.lines)) fail('"lines" must be an array');
  const known = new Set(kinds);
  const seen = new Set();
  data.lines.forEach((l, i) => {
    const at = `lines[${i}]`;
    if (!Array.isArray(l) || l.length !== 3) fail(`${at}: expected [ref, kind, coords]`);
    const [ref, kind, coords] = l;
    if (typeof ref !== 'string' || !ROAD_HAZARD_REF_RE.test(ref)) fail(`${at}: ref must be w followed by a number (optionally #number)`);
    if (seen.has(ref)) fail(`${at}: duplicate ref (${ref})`);
    seen.add(ref);
    if (!known.has(kind)) fail(`${at}: unknown kind (${String(kind)})`);
    if (!Array.isArray(coords) || coords.length < 2) fail(`${at}: at least two points are required`);
    if (maxVertices !== undefined && coords.length > maxVertices) fail(`${at}: at most ${maxVertices} points are allowed (${coords.length})`);
    coords.forEach((c, j) => {
      if (!Array.isArray(c) || c.length !== 2) fail(`${at}.coords[${j}]: expected [lon, lat]`);
      const [lon, lat] = c;
      if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) fail(`${at}.coords[${j}]: lon must be a number between -180 and 180`);
      if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) fail(`${at}.coords[${j}]: lat must be a number between -90 and 90`);
    });
  });
  return data;
}

const MOTORWAY_HIGHWAYS = new Set(['motorway', 'motorway_link']);
const TRUNK_HIGHWAYS = new Set(['trunk', 'trunk_link']);
const MOTORROAD_HIGHWAYS = new Set(['trunk', 'trunk_link', 'primary']);
const CROSSING_HIGHWAYS = new Set(['footway', 'path', 'steps', 'pedestrian', 'cycleway']);
/** `bridge=*` / `tunnel=*`: any value except `no` (and empty). */
const isStructure = (v) => typeof v === 'string' && v !== '' && v !== 'no';
const onStructure = (t) => isStructure(t.bridge) || isStructure(t.tunnel);

/**
 * The tag rules in ONE place, in priority order (the first matching rule wins). Each rule: (tags) => boolean.
 *  - motorway: highway=motorway|motorway_link;
 *  - motorroad: highway=trunk|trunk_link|primary with motorroad=yes; also trunk|trunk_link with foot=no;
 *  - bridge / tunnel sections of the hazard kinds are left out (a pedestrian walks on the ground under a viaduct or above a tunnel); highway=construction / proposed never match;
 *  - crossing: footway, path, steps, pedestrian or cycleway with foot!=no on a bridge or in a tunnel. Keeping only those near a hazard line is done by buildHazards.
 */
export const HAZARD_RULES = [
  { kind: 'motorway', test: (t) => MOTORWAY_HIGHWAYS.has(t.highway) && !onStructure(t) },
  { kind: 'motorroad', test: (t) => ((MOTORROAD_HIGHWAYS.has(t.highway) && t.motorroad === 'yes') || (TRUNK_HIGHWAYS.has(t.highway) && t.foot === 'no')) && !onStructure(t) },
  { kind: 'crossing', test: (t) => CROSSING_HIGHWAYS.has(t.highway) && t.foot !== 'no' && onStructure(t) },
];

/** @returns the kind (motorway | motorroad | crossing), or null */
export function classifyHazardTags(tags) {
  if (tags === null || typeof tags !== 'object') return null;
  for (const r of HAZARD_RULES) if (r.test(tags)) return r.kind;
  return null;
}

/**
 * The `osmium tags-filter` steps (a coarse filter; the exact decision is classifyHazardTags). Each step: { name, input, expressions }.
 *  - `hazards`: motorway / motorroad candidates from the source;
 *  - `structures` -> `crossings`: first all bridge / tunnel ways, then the pedestrian and cycle ways among them (so the country's whole footway network is never filtered).
 */
export const OSMIUM_FILTER_STEPS = [
  { name: 'hazards', input: 'source', expressions: ['w/highway=motorway,motorway_link,trunk,trunk_link', 'w/motorroad=yes'] },
  { name: 'structures', input: 'source', expressions: ['w/bridge', 'w/tunnel'] },
  { name: 'crossings', input: 'structures', expressions: ['w/highway=footway,path,steps,pedestrian,cycleway'] },
];

// ---------- geometry ----------
/** Physical constant: the Earth's radius (degrees -> metres). */
const EARTH_RADIUS_M = 6371008.8;
const M_PER_DEG = (Math.PI / 180) * EARTH_RADIUS_M;
/** Implementation parameter: the spatial grid cell is this many times the crossing buffer. */
const GRID_CELL_FACTOR = 20;
const round6 = (x) => Math.round(x * 1e6) / 1e6;

const finite = (c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;

/** Point-to-segment distance in a plane (metres); a degenerate segment gives the point-to-point distance. */
function pointSegM(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + t * dx - px; const qy = ay + t * dy - py;
  return Math.sqrt(qx * qx + qy * qy);
}

/**
 * Douglas-Peucker simplification in metres (planar projection around the first point). End points are kept; the distance is measured to the segment
 * (so closed lines, whose two end points coincide, work too). Iterative (no recursion depth problem). @returns a subsequence of the original points
 */
export function simplifyLine(coords, toleranceM) {
  const n = coords.length;
  if (n <= 2) return coords.slice();
  const k = Math.cos((coords[0][1] * Math.PI) / 180);
  const xs = coords.map((c) => (c[0] - coords[0][0]) * k * M_PER_DEG);
  const ys = coords.map((c) => (c[1] - coords[0][1]) * M_PER_DEG);
  const keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let best = -1; let bd = toleranceM;
    for (let i = a + 1; i < b; i++) {
      const d = pointSegM(xs[i], ys[i], xs[a], ys[a], xs[b], ys[b]);
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return coords.filter((_, i) => keep[i] === 1);
}

/** Segment-to-segment distance (metres) in a plane at the mean latitude of the four points; 0 if they cross. */
function segSegM(a, b, c, d) {
  const k = Math.cos((((a[1] + b[1] + c[1] + d[1]) / 4) * Math.PI) / 180);
  const P = (p) => [(p[0] - a[0]) * k * M_PER_DEG, (p[1] - a[1]) * M_PER_DEG];
  const [ax, ay] = P(a); const [bx, by] = P(b); const [cx, cy] = P(c); const [dx, dy] = P(d);
  const orient = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const o1 = orient(ax, ay, bx, by, cx, cy); const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay); const o4 = orient(cx, cy, dx, dy, bx, by);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return 0;
  return Math.min(pointSegM(ax, ay, cx, cy, dx, dy), pointSegM(bx, by, cx, cy, dx, dy), pointSegM(cx, cy, ax, ay, bx, by), pointSegM(dx, dy, ax, ay, bx, by));
}

/** Grid index of the hazard segments (for the buffer filter). A segment is stored in every cell touched by its bounding box grown by the buffer. */
function buildSegmentIndex(hazardLines, bufferM) {
  let sumLat = 0; let cnt = 0;
  for (const l of hazardLines) for (const c of l) { sumLat += c[1]; cnt++; }
  const stepLat = (bufferM * GRID_CELL_FACTOR) / M_PER_DEG;
  const stepLon = stepLat / Math.max(Math.cos(((cnt ? sumLat / cnt : 0) * Math.PI) / 180), 0.01);
  const cells = new Map();
  const marginLat = bufferM / M_PER_DEG;
  for (const l of hazardLines) {
    for (let i = 0; i < l.length - 1; i++) {
      const a = l[i]; const b = l[i + 1];
      const maxAbsLat = Math.max(Math.abs(a[1]), Math.abs(b[1]));
      const marginLon = marginLat / Math.max(Math.cos((maxAbsLat * Math.PI) / 180), 0.01);
      const x0 = Math.floor((Math.min(a[0], b[0]) - marginLon) / stepLon); const x1 = Math.floor((Math.max(a[0], b[0]) + marginLon) / stepLon);
      const y0 = Math.floor((Math.min(a[1], b[1]) - marginLat) / stepLat); const y1 = Math.floor((Math.max(a[1], b[1]) + marginLat) / stepLat);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const key = `${x}:${y}`;
        let arr = cells.get(key);
        if (!arr) { arr = []; cells.set(key, arr); }
        arr.push([a, b]);
      }
    }
  }
  return { cells, stepLat, stepLon };
}

/** True if some segment of the line is within bufferM metres of some indexed segment. */
function lineNearIndex(line, index, bufferM) {
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i]; const b = line[i + 1];
    const x0 = Math.floor(Math.min(a[0], b[0]) / index.stepLon); const x1 = Math.floor(Math.max(a[0], b[0]) / index.stepLon);
    const y0 = Math.floor(Math.min(a[1], b[1]) / index.stepLat); const y1 = Math.floor(Math.max(a[1], b[1]) / index.stepLat);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const arr = index.cells.get(`${x}:${y}`);
      if (arr) for (const [c, d] of arr) if (segSegM(a, b, c, d) <= bufferM) return true;
    }
  }
  return false;
}

/** The line of an OSM way's GeoJSON geometry: a LineString (a closed one too, e.g. a roundabout); anything else (point, area) -> null. */
export function geometryLine(g) {
  const line = g !== null && typeof g === 'object' && g.type === 'LineString' ? g.coordinates : null;
  return Array.isArray(line) && line.length >= 2 && line.every(finite) ? line : null;
}

/** A line simplified, rounded to 6 decimals, without consecutive duplicate points; null if fewer than two distinct points remain. */
export function prepareLine(coords, toleranceM) {
  const out = [];
  for (const c of simplifyLine(coords, toleranceM)) {
    const p = [round6(c[0]), round6(c[1])];
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out.length >= 2 ? out : null;
}

/**
 * Splits a line longer than `maxVertices`: the pieces share an end point, the refs are `ref#1`, `ref#2`, ...; a shorter line is unchanged (no #number).
 * @returns [[ref, coords], ...]
 */
export function splitLine(ref, coords, maxVertices) {
  if (coords.length <= maxVertices) return [[ref, coords]];
  const out = [];
  const step = maxVertices - 1;
  for (let s = 0, n = 1; s < coords.length - 1; s += step, n++) out.push([`${ref}#${n}`, coords.slice(s, s + maxVertices)]);
  return out;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The final list from the input lines: one ref once (the first occurrence), pedestrian crossings only within crossingKeepBufferM of a hazard line,
 * long lines split, sorted by ref (byte order).
 * @param lines GeoJSON lines (text; osmium's geojsonseq may put a RS character (0x1E) in front)
 * @returns { lines: [[ref, kind, coords], ...], stats }
 */
export function buildHazards(lines, { simplifyToleranceM, maxVertices, crossingKeepBufferM }) {
  const stats = { lines: 0, bad: 0, skipped: 0, duplicates: 0, degenerate: 0, crossingsFar: 0, kept: 0, pieces: 0, byKind: Object.fromEntries(ROAD_HAZARD_KINDS.map((k) => [k, 0])) };
  const byRef = new Map();
  for (const raw of lines) {
    const text = String(raw).replace(/^\u001e/, '').trim();
    if (text === '') continue;
    stats.lines++;
    let f;
    try { f = JSON.parse(text); } catch { stats.bad++; continue; }
    if (f === null || typeof f !== 'object' || f.type !== 'Feature' || typeof f.id !== 'string') { stats.skipped++; continue; }
    const ref = osmRef(f.id);
    const kind = ROAD_HAZARD_REF_RE.test(ref) ? classifyHazardTags(f.properties) : null;
    if (kind === null) { stats.skipped++; continue; }
    if (byRef.has(ref)) { stats.duplicates++; continue; }
    const line = geometryLine(f.geometry);
    const coords = line === null ? null : prepareLine(line, simplifyToleranceM);
    if (coords === null) { stats.degenerate++; continue; }
    byRef.set(ref, { kind, coords });
  }
  const hazardLines = [...byRef.values()].filter((e) => e.kind !== 'crossing').map((e) => e.coords);
  const index = buildSegmentIndex(hazardLines, crossingKeepBufferM);
  const out = [];
  for (const [ref, e] of byRef) {
    if (e.kind === 'crossing' && !lineNearIndex(e.coords, index, crossingKeepBufferM)) { stats.crossingsFar++; continue; }
    stats.byKind[e.kind]++;
    stats.kept++;
    for (const [r, c] of splitLine(ref, e.coords, maxVertices)) { out.push([r, e.kind, c]); stats.pieces++; }
  }
  out.sort((a, b) => cmp(a[0], b[0]));
  return { lines: out, stats };
}

/** Deterministic file content; one line per row (diff friendly). */
export function renderRoadHazardFile({ version, country, extractDate, lines }) {
  const head = `{\n"version": ${version},\n"country": ${JSON.stringify(country)},\n"extractDate": ${JSON.stringify(extractDate)},\n"source": ${JSON.stringify(SOURCE_NOTE)},\n"lines": [\n`;
  const body = lines.map((l) => JSON.stringify(l)).join(',\n');
  return `${head}${body}${lines.length ? '\n' : ''}]\n}\n`;
}

/** The next version: the existing file's version if the lines did not change; one more if they did; 1 if there is no file. */
export function nextHazardVersion(existing, lines) {
  if (!existing || !Number.isInteger(existing.version)) return 1;
  return JSON.stringify(existing.lines) === JSON.stringify(lines) ? existing.version : existing.version + 1;
}
