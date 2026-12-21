// scripts/hiking-trails-lib.mjs — pure functions of the hiking trails extractor (no database, no network, no osmium calls).
// Input: one JSON line per OpenStreetMap route relation, with its tags and the geometry of its member ways. The lines are produced from the output of
// `osmium cat -f opl` by parseOplRoutes (below). No external geo library: simplification (Douglas-Peucker) and splitting are implemented here.
// Shared helpers (name cleaning, region index, line reading) come from pet-places-lib.mjs. Data: (c) OpenStreetMap contributors, ODbL - the output is a derived database.
import { cleanName, readLines, SOURCE_NOTE } from './pet-places-lib.mjs';

export { SOURCE_NOTE };
export const TRAIL_COLORS = ['blue', 'red', 'green', 'yellow', 'other'];
export const TRAIL_NETWORKS = ['iwn', 'nwn', 'rwn', 'lwn'];
export const TRAIL_REF_RE = /^r[1-9][0-9]*#[1-9][0-9]*$/;
export const COLOR_LABELS = { blue: 'Blue marking', red: 'Red marking', green: 'Green marking', yellow: 'Yellow marking', other: 'Other / unknown marking' };

/**
 * The colour rules, in one place. Colour names (lower-cased) map to a class; everything else is `other`.
 * The class is the FIRST known colour among the candidates, in this order: the foreground part of `osmc:symbol`, its background part, then the `colour` tag.
 */
export const TRAIL_COLOR_RULES = [
  { color: 'blue', names: ['blue'] },
  { color: 'red', names: ['red'] },
  { color: 'green', names: ['green'] },
  { color: 'yellow', names: ['yellow'] },
];

/** A colour name (e.g. `blue`, `Blue`, `blue_bar`) to a class, or null when it is not one of the four known colours. The part before `_` is the colour. */
export function colorOfName(name) {
  if (typeof name !== 'string') return null;
  const base = name.trim().toLowerCase().split('_')[0];
  for (const r of TRAIL_COLOR_RULES) if (r.names.includes(base)) return r.color;
  return null;
}

/** `osmc:symbol` = `waycolor:background:foreground[:text[:textcolor]]` (e.g. `blue:white:blue_bar`). Returns [foreground, background] (missing -> null). */
export function osmcParts(symbol) {
  if (typeof symbol !== 'string') return [null, null];
  const f = symbol.split(':');
  const clean = (s) => (s === undefined || s.trim() === '' ? null : s.trim());
  return [clean(f[2]), clean(f[1])];
}

/** The colour class (blue | red | green | yellow | other) from the relation tags. */
export function classifyTrailColor(tags) {
  const t = tags !== null && typeof tags === 'object' ? tags : {};
  const [fg, bg] = osmcParts(t['osmc:symbol']);
  for (const cand of [fg, bg, t.colour]) {
    const c = colorOfName(cand);
    if (c !== null) return c;
  }
  return 'other';
}

/** The network if the OSM value is known (iwn | nwn | rwn | lwn), otherwise null (the relation is kept either way). */
export const networkOf = (tags) => (TRAIL_NETWORKS.includes(tags?.network) ? tags.network : null);

/** Member way roles that become lines: no role, forward, backward, main (alternative, approach, excursion etc. are left out). */
export const WAY_ROLES = new Set(['', 'forward', 'backward', 'main']);

/** Only `type=route` + `route=hiking` relations are kept. */
export const isHikingRoute = (tags) => tags !== null && typeof tags === 'object' && tags.type === 'route' && tags.route === 'hiking';

/** Tags carried into the intermediate lines (the rest is dropped). */
export const KEPT_TAGS = ['type', 'route', 'name', 'ref', 'network', 'osmc:symbol', 'colour'];

/** The osmium calls for one input: filtering (referenced ways and nodes are kept: no -R), then conversion to OPL. Each step: [command, args]. */
export function osmiumTrailCommands(pbf, workDir, name) {
  const filtered = `${workDir}/${name}.hiking.osm.pbf`;
  const opl = `${workDir}/${name}.hiking.opl`;
  return [
    ['osmium', ['tags-filter', pbf, 'r/route=hiking', '-o', filtered, '--overwrite']],
    ['osmium', ['cat', filtered, '-f', 'opl', '-o', opl, '--overwrite']],
  ];
}

// ---------- OPL reader ----------
/** Resolves OPL escapes (%hex%). */
export const oplDecode = (s) => (s.includes('%') ? s.replace(/%([0-9a-fA-F]+)%/g, (_, h) => String.fromCodePoint(parseInt(h, 16))) : s);

/** An OPL tag field (`Tkey=val,key2=val2`) to an object (only KEPT_TAGS). */
export function oplTags(field) {
  const out = {};
  if (field === undefined || field.length <= 1) return out;
  for (const kv of field.slice(1).split(',')) {
    const i = kv.indexOf('=');
    if (i < 0) continue;
    const k = oplDecode(kv.slice(0, i));
    if (KEPT_TAGS.includes(k)) out[k] = oplDecode(kv.slice(i + 1));
  }
  return out;
}

/**
 * From the lines of `osmium cat -f opl` (nodes, ways, relations in this order) to route lines: one `type=route` + `route=hiking` relation per line
 * `{ id: "r123", tags: {...KEPT_TAGS}, ways: [{ id: "w5", role, coords: [[lon, lat], ...] }, ...] }`. Only way members; missing nodes are skipped.
 * A generator: relations are yielded one by one (the node and way tables stay in memory). @param lines the OPL lines
 */
export function* parseOplRoutes(lines) {
  const nodeIdx = new Map();
  let lon = new Float64Array(1 << 16);
  let lat = new Float64Array(1 << 16);
  let n = 0;
  const ways = new Map(); // way id -> node indexes
  for (const line of lines) {
    if (line === '') continue;
    const c = line[0];
    if (c !== 'n' && c !== 'w' && c !== 'r') continue;
    const fields = line.split(' ');
    const id = Number(fields[0].slice(1));
    if (!Number.isSafeInteger(id)) continue;
    if (c === 'n') {
      let x = NaN; let y = NaN;
      for (let i = 1; i < fields.length; i++) { const f = fields[i]; if (f[0] === 'x') x = (f.length > 1 ? Number(f.slice(1)) : NaN); else if (f[0] === 'y') y = (f.length > 1 ? Number(f.slice(1)) : NaN); }
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue; // deleted node or no location (empty x / y field: NaN)
      if (n === lon.length) { const l2 = new Float64Array(n * 2); l2.set(lon); lon = l2; const a2 = new Float64Array(n * 2); a2.set(lat); lat = a2; }
      lon[n] = x; lat[n] = y; nodeIdx.set(id, n); n++;
    } else if (c === 'w') {
      const nf = fields.find((f, i) => i > 0 && f[0] === 'N');
      if (nf === undefined) continue;
      const idxs = [];
      for (const s of nf.slice(1).split(',')) { if (s === '') continue; const k = nodeIdx.get(Number(s.slice(1))); if (k !== undefined) idxs.push(k); }
      ways.set(id, idxs);
    } else {
      const tf = fields.find((f, i) => i > 0 && f[0] === 'T');
      const tags = oplTags(tf);
      if (!isHikingRoute(tags)) continue;
      const mf = fields.find((f, i) => i > 0 && f[0] === 'M');
      const out = [];
      if (mf !== undefined) {
        for (const m of mf.slice(1).split(',')) {
          const mm = /^w([0-9]+)@(.*)$/.exec(m);
          if (!mm) continue;
          const idxs = ways.get(Number(mm[1]));
          if (!idxs || idxs.length < 2) continue;
          out.push({ id: `w${mm[1]}`, role: oplDecode(mm[2]), coords: idxs.map((k) => [lon[k], lat[k]]) });
        }
      }
      yield { id: `r${id}`, tags, ways: out };
    }
  }
}

/** The lines of an OPL file. */
export const readOplLines = (file) => readLines(file);

// ---------- geometry ----------
/** Physical constant: Earth radius, for the degree to metre conversion. */
const EARTH_RADIUS_M = 6371008.8;
const M_PER_DEG = (Math.PI / 180) * EARTH_RADIUS_M;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const finite = (c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;

/** Point to segment distance in a plane projection (metres); a degenerate segment gives the point to point distance. */
function pointSegM(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + t * dx - px; const qy = ay + t * dy - py;
  return Math.sqrt(qx * qx + qy * qy);
}

/**
 * Douglas-Peucker simplification in metres (in a plane projection around the first point). End points are kept; the distance is measured to the segment
 * (so closed lines work too). Iterative (no recursion depth problem). @returns a subsequence of the original points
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

/** A line simplified, rounded to 6 decimals, without consecutive equal points; null when fewer than two distinct points remain. */
export function prepareLine(coords, toleranceM) {
  const out = [];
  for (const c of simplifyLine(coords, toleranceM)) {
    const p = [round6(c[0]), round6(c[1])];
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out.length >= 2 ? out : null;
}

/** A line longer than maxVertices is split; the pieces meet at a shared point; a shorter line is unchanged. @returns [coords, ...] */
export function splitLine(coords, maxVertices) {
  if (coords.length <= maxVertices) return [coords];
  const out = [];
  const step = maxVertices - 1;
  for (let s = 0; s < coords.length - 1; s += step) out.push(coords.slice(s, s + maxVertices));
  return out;
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The final list: a relation once (first occurrence wins), member ways by role, one line per way, simplified, long lines split, sorted by ref (byte order).
 * A repeated way inside one relation is skipped. @param lines JSON lines (text; a line without `id`, e.g. a comment, is skipped)
 * @returns { trails: [[ref, color, network, name, refLabel, coords], ...], stats }
 */
export function buildTrails(lines, { simplifyToleranceM, maxVertices, maxNameLength }) {
  const stats = { lines: 0, bad: 0, skipped: 0, duplicates: 0, degenerate: 0, routes: 0, pieces: 0, byColor: Object.fromEntries(TRAIL_COLORS.map((k) => [k, 0])) };
  const seen = new Set();
  const out = [];
  for (const raw of lines) {
    const text = String(raw).replace(/^\u001e/, '').trim();
    if (text === '') continue;
    stats.lines++;
    let r;
    try { r = JSON.parse(text); } catch { stats.bad++; continue; }
    if (r === null || typeof r !== 'object' || typeof r.id !== 'string' || !/^r[1-9][0-9]*$/.test(r.id) || !Array.isArray(r.ways) || !isHikingRoute(r.tags)) { stats.skipped++; continue; }
    if (seen.has(r.id)) { stats.duplicates++; continue; }
    seen.add(r.id);
    const color = classifyTrailColor(r.tags);
    const network = networkOf(r.tags);
    const name = cleanName(r.tags.name, maxNameLength);
    const refLabel = cleanName(r.tags.ref, maxNameLength);
    const usedWays = new Set();
    let seq = 0;
    for (const w of r.ways) {
      if (w === null || typeof w !== 'object' || !WAY_ROLES.has(w.role ?? '') || !Array.isArray(w.coords) || w.coords.length < 2 || !w.coords.every(finite)) continue;
      if (typeof w.id === 'string') { if (usedWays.has(w.id)) continue; usedWays.add(w.id); }
      const coords = prepareLine(w.coords, simplifyToleranceM);
      if (coords === null) { stats.degenerate++; continue; }
      for (const c of splitLine(coords, maxVertices)) {
        seq++;
        out.push([`${r.id}#${seq}`, color, network, name, refLabel, c]);
        stats.pieces++;
      }
    }
    if (seq > 0) { stats.routes++; stats.byColor[color]++; }
  }
  out.sort((a, b) => cmp(a[0], b[0]));
  return { trails: out, stats };
}

/** Deterministic file content; one line per trail (diff friendly). */
export function renderTrailFile({ version, country, extractDate, trails }) {
  const head = `{\n"version": ${version},\n"country": ${JSON.stringify(country)},\n"extractDate": ${JSON.stringify(extractDate)},\n"source": ${JSON.stringify(SOURCE_NOTE)},\n"trails": [\n`;
  const body = trails.map((t) => JSON.stringify(t)).join(',\n');
  return `${head}${body}${trails.length ? '\n' : ''}]\n}\n`;
}

/** The next version: the existing file's version if the lines did not change; one more if they did; 1 when there is no file. */
export function nextTrailVersion(existing, trails) {
  if (!existing || !Number.isInteger(existing.version)) return 1;
  return JSON.stringify(existing.trails) === JSON.stringify(trails) ? existing.version : existing.version + 1;
}

/** Checks a country file before it is written; a bad content is an error. */
export function validateTrailFile(data, countryId, { maxVertices, maxNameLength } = {}) {
  const label = `data/hiking-trails/${countryId}.json`;
  const fail = (m) => { throw new Error(`${label}: ${m}`); };
  if (data === null || typeof data !== 'object' || Array.isArray(data)) fail('object expected');
  if (!Number.isInteger(data.version) || data.version < 1) fail('"version" must be a positive integer');
  if (data.country !== countryId) fail(`"country" (${data.country}) does not match the file name`);
  if (typeof data.source !== 'string' || data.source === '') fail('"source" must be a string');
  if (typeof data.extractDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.extractDate)) fail('"extractDate" must be a YYYY-MM-DD string');
  if (!Array.isArray(data.trails)) fail('"trails" must be an array');
  const known = new Set(TRAIL_COLORS);
  const seen = new Set();
  const optText = (v, at, what) => {
    if (v === null) return;
    if (typeof v !== 'string' || v === '') fail(`${at}: ${what} must be null or a non-empty string`);
    if (maxNameLength !== undefined && [...v].length > maxNameLength) fail(`${at}: ${what} is at most ${maxNameLength} characters`);
  };
  data.trails.forEach((t, i) => {
    const at = `trails[${i}]`;
    if (!Array.isArray(t) || t.length !== 6) fail(`${at}: [ref, color, network, name, refLabel, coords] expected`);
    const [ref, color, network, name, refLabel, coords] = t;
    if (typeof ref !== 'string' || !TRAIL_REF_RE.test(ref)) fail(`${at}: ref must look like r123#1`);
    if (seen.has(ref)) fail(`${at}: duplicate ref (${ref})`);
    seen.add(ref);
    if (!known.has(color)) fail(`${at}: unknown colour (${String(color)})`);
    if (network !== null && !TRAIL_NETWORKS.includes(network)) fail(`${at}: unknown network (${String(network)})`);
    optText(name, at, 'name');
    optText(refLabel, at, 'ref label');
    if (!Array.isArray(coords) || coords.length < 2) fail(`${at}: at least two points required`);
    if (maxVertices !== undefined && coords.length > maxVertices) fail(`${at}: at most ${maxVertices} points (${coords.length})`);
    coords.forEach((c, j) => {
      if (!Array.isArray(c) || c.length !== 2) fail(`${at}.coords[${j}]: [lon, lat] expected`);
      const [lon, lat] = c;
      if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) fail(`${at}.coords[${j}]: lon must be a number between -180 and 180`);
      if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) fail(`${at}.coords[${j}]: lat must be a number between -90 and 90`);
    });
  });
  return data;
}
