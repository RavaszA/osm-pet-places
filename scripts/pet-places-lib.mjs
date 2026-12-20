// scripts/pet-places-lib.mjs - pure functions of the pet places extractor (no database, no network, no osmium calls).
// Input: lines of `osmium export -f geojsonseq -u type_id` (one GeoJSON Feature per line; the `id` is n123 / w456 / r789, `properties` are the OSM tags).
// No external geo library: the representative point is a small planar computation.
// Data: (c) OpenStreetMap contributors, ODbL - the output is a derived database.
import { openSync, readSync, closeSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export const PET_PLACE_CATEGORIES = ['dog_park', 'vet', 'pet_shop', 'grooming', 'shelter', 'dog_friendly', 'water', 'dog_waste'];
export const PET_PLACE_REF_RE = /^[nwr][1-9][0-9]*$/;
export const DEFAULT_MAX_NAME_LENGTH = 80;

export const ODBL_NOTICE = '© OpenStreetMap contributors, ODbL - the data is a derived database (share-alike).';
export const SOURCE_NOTE = 'OpenStreetMap (ODbL)';
export const CATEGORY_LABELS = {
  dog_park: 'Dog park', vet: 'Veterinarian', pet_shop: 'Pet shop', grooming: 'Pet grooming', shelter: 'Animal shelter',
  dog_friendly: 'Dog-friendly place', water: 'Drinking water', dog_waste: 'Dog waste bin',
};

/**
 * Validates one country file ({ version, country, source, extractDate, places: [[ref, category, name|null, lon, lat], ...] }).
 * @returns the validated data; throws on any problem
 */
export function validatePetPlaceFile(data, countryId, { categories = PET_PLACE_CATEGORIES, maxNameLength } = {}) {
  const label = `data/${countryId}.json`;
  const fail = (m) => { throw new Error(`${label}: ${m}`); };
  if (data === null || typeof data !== 'object' || Array.isArray(data)) fail('the object is missing');
  if (!Number.isInteger(data.version) || data.version < 1) fail('"version" must be a positive integer');
  if (data.country !== countryId) fail(`"country" (${data.country}) does not match the file name`);
  if (typeof data.source !== 'string' || data.source === '') fail('"source" must be a string');
  if (typeof data.extractDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.extractDate)) fail('"extractDate" must be a YYYY-MM-DD string');
  if (!Array.isArray(data.places)) fail('"places" must be an array');
  const known = new Set(categories);
  const seen = new Set();
  data.places.forEach((p, i) => {
    const at = `places[${i}]`;
    if (!Array.isArray(p) || p.length !== 5) fail(`${at}: expected [ref, category, name, lon, lat]`);
    const [ref, category, name, lon, lat] = p;
    if (typeof ref !== 'string' || !PET_PLACE_REF_RE.test(ref)) fail(`${at}: ref must be n/w/r followed by a number`);
    if (seen.has(ref)) fail(`${at}: duplicate ref (${ref})`);
    seen.add(ref);
    if (!known.has(category)) fail(`${at}: unknown category (${String(category)})`);
    if (name !== null && (typeof name !== 'string' || name === '' || (maxNameLength !== undefined && [...name].length > maxNameLength))) fail(`${at}: name must be null or a non-empty string of at most ${maxNameLength ?? '?'} characters`);
    if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) fail(`${at}: lon must be a number between -180 and 180`);
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) fail(`${at}: lat must be a number between -90 and 90`);
  });
  return data;
}

const HOSPITALITY = new Set(['cafe', 'restaurant', 'bar', 'pub', 'fast_food', 'ice_cream', 'biergarten']);
const has = (tags, k, ...vals) => vals.includes(tags[k]);

/**
 * The tag rules in ONE place, in priority order (the first matching rule wins). Each rule: (tags) => boolean.
 * The `access=private|no` exclusion is shared by all categories (see classifyTags).
 */
export const PLACE_RULES = [
  { category: 'dog_park', test: (t) => has(t, 'leisure', 'dog_park') },
  { category: 'vet', test: (t) => has(t, 'amenity', 'veterinary') },
  { category: 'pet_shop', test: (t) => has(t, 'shop', 'pet') },
  { category: 'grooming', test: (t) => has(t, 'shop', 'pet_grooming') },
  { category: 'shelter', test: (t) => has(t, 'amenity', 'animal_shelter') },
  { category: 'dog_friendly', test: (t) => (HOSPITALITY.has(t.amenity) || (t.shop !== undefined && t.shop !== '')) && has(t, 'dog', 'yes', 'leashed') },
  { category: 'water', test: (t) => has(t, 'amenity', 'drinking_water') },
  { category: 'dog_waste', test: (t) => (t.amenity === 'waste_basket' && typeof t.waste === 'string' && t.waste.split(';').map((s) => s.trim()).includes('dog_excrement')) || t.vending === 'excrement_bags' },
];

/** @returns the category code, or null (not a place / excluded) */
export function classifyTags(tags) {
  if (tags === null || typeof tags !== 'object') return null;
  if (tags.access === 'private' || tags.access === 'no') return null;
  for (const r of PLACE_RULES) if (r.test(tags)) return r.category;
  return null;
}

/** The `osmium tags-filter` expressions (a coarse filter; the exact decision is classifyTags). */
export const OSMIUM_FILTERS = [
  'nwr/leisure=dog_park', 'nwr/amenity=veterinary,animal_shelter,drinking_water', 'nwr/shop=pet,pet_grooming',
  'nwr/dog=yes,leashed', 'nwr/waste', 'nwr/vending=excrement_bags',
];

// ---------- geometry ----------
const round6 = (x) => Math.round(x * 1e6) / 1e6;

/** Planar projection for the computation: longitude scaled by the cosine of the mean latitude. */
function planar(coords) {
  const lat0 = coords.reduce((s, c) => s + c[1], 0) / coords.length;
  const k = Math.cos((lat0 * Math.PI) / 180);
  return { k, pts: coords.map((c) => [c[0] * k, c[1]]) };
}

function ringArea2(pts) { // signed double area
  let a = 0;
  for (let i = 0; i < pts.length - 1; i++) a += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
  return a;
}

function ringCentroid(pts) { // [cx, cy, area2] (signed)
  const a2 = ringArea2(pts);
  if (a2 === 0) return null;
  let cx = 0; let cy = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const f = pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
    cx += (pts[i][0] + pts[i + 1][0]) * f;
    cy += (pts[i][1] + pts[i + 1][1]) * f;
  }
  return [cx / (3 * a2), cy / (3 * a2), a2];
}

function pointInRing(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]; const [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function nearestVertex(x, y, pts) {
  let best = pts[0]; let bd = Infinity;
  for (const p of pts) { const d = (p[0] - x) ** 2 + (p[1] - y) ** 2; if (d < bd) { bd = d; best = p; } }
  return best;
}

/** Centre of one polygon (outer ring + holes): weighted centroid; if it falls outside (or in a hole), the nearest vertex of the outer ring. @returns { x, y, area } in the plane */
function polygonCenter(rings, k) {
  const proj = rings.map((r) => r.map((c) => [c[0] * k, c[1]]));
  let sa = 0; let sx = 0; let sy = 0;
  proj.forEach((ring, i) => {
    const c = ringCentroid(ring);
    if (!c) return;
    const sign = i === 0 ? 1 : -1; // the outer ring counts +, holes -, using absolute areas (orientation-independent)
    const a = Math.abs(c[2]) * sign;
    sa += a; sx += c[0] * a; sy += c[1] * a;
  });
  const outer = proj[0];
  if (sa === 0) { const m = outer.reduce((s, p) => [s[0] + p[0], s[1] + p[1]], [0, 0]); return { x: m[0] / outer.length, y: m[1] / outer.length, area: 0 }; }
  let x = sx / sa; let y = sy / sa;
  const inside = pointInRing(x, y, outer) && !proj.slice(1).some((h) => pointInRing(x, y, h));
  if (!inside) { const v = nearestVertex(x, y, outer); x = v[0]; y = v[1]; }
  return { x, y, area: Math.abs(ringArea2(outer)) };
}

/**
 * One representative [lon, lat] point (rounded to 6 decimals) of a GeoJSON geometry, or null if unusable.
 * Point: itself; LineString: length-weighted midpoint snapped to the nearest vertex; (Multi)Polygon: weighted centroid
 * (for a MultiPolygon the largest part), or the nearest vertex if the centroid falls outside.
 */
export function geometryPoint(g) {
  if (g === null || typeof g !== 'object') return null;
  const finite = (c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]);
  if (g.type === 'Point') return finite(g.coordinates) ? [round6(g.coordinates[0]), round6(g.coordinates[1])] : null;
  if (g.type === 'LineString' || g.type === 'MultiLineString') {
    const lines = (g.type === 'LineString' ? [g.coordinates] : g.coordinates).filter((l) => Array.isArray(l) && l.length > 0 && l.every(finite));
    if (lines.length === 0) return null;
    const all = lines.flat();
    const { k } = planar(all);
    let tl = 0; let sx = 0; let sy = 0;
    for (const l of lines) for (let i = 0; i < l.length - 1; i++) {
      const dx = (l[i + 1][0] - l[i][0]) * k; const dy = l[i + 1][1] - l[i][1];
      const len = Math.hypot(dx, dy);
      tl += len; sx += ((l[i][0] + l[i + 1][0]) / 2) * k * len; sy += ((l[i][1] + l[i + 1][1]) / 2) * len;
    }
    const proj = all.map((c) => [c[0] * k, c[1]]);
    const t = tl === 0 ? nearestVertex(proj[0][0], proj[0][1], proj) : nearestVertex(sx / tl, sy / tl, proj);
    return [round6(t[0] / k), round6(t[1])];
  }
  if (g.type === 'Polygon' || g.type === 'MultiPolygon') {
    const polys = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).filter((p) => Array.isArray(p) && p.length > 0 && p.every((r) => Array.isArray(r) && r.length >= 3 && r.every(finite)));
    if (polys.length === 0) return null;
    const { k } = planar(polys.flat(2));
    let best = null;
    for (const p of polys) { const c = polygonCenter(p, k); if (best === null || c.area > best.area) best = c; }
    return [round6(best.x / k), round6(best.y)];
  }
  return null;
}

// ---------- processing ----------
/** @returns the name (cut to maxNameLength characters) or null */
export function cleanName(name, maxNameLength) {
  if (typeof name !== 'string') return null;
  const t = name.replace(/\s+/g, ' ').trim();
  if (t === '') return null;
  return [...t].slice(0, maxNameLength).join('').trim() || null;
}

// osmium exports areas as `a<n>`: even = closed way (w n/2), odd = multipolygon relation (r (n-1)/2).
export function osmRef(id) {
  const m = /^a([0-9]+)$/.exec(id);
  if (!m) return id;
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n)) return id;
  return n % 2 === 0 ? `w${n / 2}` : `r${(n - 1) / 2}`;
}

/** One GeoJSON feature -> [ref, category, name, lon, lat], or null. */
export function featureToPlace(f, { maxNameLength, excludeRefs = new Set() }) {
  if (f === null || typeof f !== 'object' || f.type !== 'Feature') return null;
  const ref = typeof f.id === 'string' ? osmRef(f.id) : null;
  if (ref === null || !PET_PLACE_REF_RE.test(ref) || excludeRefs.has(ref)) return null;
  const category = classifyTags(f.properties);
  if (category === null) return null;
  const pt = geometryPoint(f.geometry);
  if (pt === null) return null;
  return [ref, category, cleanName(f.properties.name, maxNameLength), pt[0], pt[1]];
}

/**
 * The final list from the lines: one ref once (the first occurrence), sorted by ref (byte order).
 * @param lines GeoJSON lines (any iterable of strings, one Feature per line; osmium geojsonseq may prefix a RS character (0x1E))
 * @returns { places, stats: { lines, bad, skipped, duplicates, kept, byCategory } }
 */
export function buildPlaces(lines, { maxNameLength, excludeRefs = new Set() }) {
  const stats = { lines: 0, bad: 0, skipped: 0, duplicates: 0, kept: 0, byCategory: Object.fromEntries(PET_PLACE_CATEGORIES.map((c) => [c, 0])) };
  const byRef = new Map();
  for (const raw of lines) {
    const line = String(raw).replace(/^\u001e/, '').trim();
    if (line === '') continue;
    stats.lines++;
    let f;
    try { f = JSON.parse(line); } catch { stats.bad++; continue; }
    const p = featureToPlace(f, { maxNameLength, excludeRefs });
    if (p === null) { stats.skipped++; continue; }
    if (byRef.has(p[0])) { stats.duplicates++; continue; }
    byRef.set(p[0], p);
  }
  const places = [...byRef.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const p of places) stats.byCategory[p[1]]++;
  stats.kept = places.length;
  return { places, stats };
}

/** The `excludeRefs` field of the exclusion list (scripts/pet-places-exclude.json) -> Set. */
export function parseExcludeList(json) {
  const list = json?.excludeRefs ?? [];
  if (!Array.isArray(list) || list.some((r) => typeof r !== 'string' || !PET_PLACE_REF_RE.test(r))) throw new Error('pet-places-exclude.json: excludeRefs must be a list of identifiers like n123 / w456 / r789.');
  return new Set(list);
}

/** Deterministic file content; one place per line (diff-friendly). */
export function renderCountryFile({ version, country, extractDate, places }) {
  const head = `{\n"version": ${version},\n"country": ${JSON.stringify(country)},\n"source": ${JSON.stringify(SOURCE_NOTE)},\n"extractDate": ${JSON.stringify(extractDate)},\n"places": [\n`;
  const body = places.map((p) => JSON.stringify(p)).join(',\n');
  return `${head}${body}${places.length ? '\n' : ''}]\n}\n`;
}

/** The next version: the existing file's version if the places did not change; one higher if they did; 1 if there is no file. */
export function nextVersion(existing, places) {
  if (!existing || !Number.isInteger(existing.version)) return 1;
  return JSON.stringify(existing.places) === JSON.stringify(places) ? existing.version : existing.version + 1;
}

// ---------- several inputs, region -> country ----------
/** The lines of one text file, one at a time (synchronous, 4 MB chunks: even a large extract is never held in memory at once). */
export function* readLines(file) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    const dec = new StringDecoder('utf8');
    let rest = '';
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const parts = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop();
      yield* parts;
    }
    rest += dec.end();
    if (rest !== '') yield rest;
  } finally { closeSync(fd); }
}

/** The lines of several files one after the other (in the given order) - the input of buildPlaces; an element on a border that appears twice is kept once, by `ref`. */
export function* readLinesOf(files) { for (const f of files) yield* readLines(f); }

// Geofabrik URL layouts: <path>-latest.osm.pbf (old) and <path>/<last segment>-latest.osm.pbf (current); both give the region path.
const REGION_URL_RE = /^https:\/\/download\.geofabrik\.de\/([a-z0-9_/-]+)-latest\.osm\.pbf$/;
export function regionPathFromUrl(url) {
  const m = typeof url === 'string' ? REGION_URL_RE.exec(url) : null;
  if (!m) return null;
  const seg = m[1].split('/');
  if (seg.length >= 2 && seg[seg.length - 1] === seg[seg.length - 2]) seg.pop();
  return seg.join('/');
}
export const REGION_PATH_RE = /^[a-z0-9_]+(?:[-/][a-z0-9_]+)*$/;
/** Region path (europe/hungary) <-> intermediate file name (europe__hungary). */
export const regionPartName = (regionPath) => regionPath.replaceAll('/', '__');
export const partRegionPath = (name) => name.replaceAll('__', '/');

/**
 * The Geofabrik `index-v1.json` -> Map<path, { path, url, countries }>. The path comes from the pbf URL (europe/hungary); the country
 * (`iso3166-1:alpha2`) is the region's own, or else the nearest ancestor's (US states inherit US). A region covering several countries
 * (e.g. Ireland + Northern Ireland, Senegal + Gambia) has several `countries`: it cannot be split by country, so processing skips it (no guessing).
 */
export function parseRegionIndex(index) {
  if (index === null || typeof index !== 'object' || !Array.isArray(index.features)) throw new Error('The region index is not in Geofabrik index-v1 shape (the features array is missing).');
  const map = new Map();
  for (const f of index.features) {
    const url = f?.properties?.urls?.pbf;
    const regionPath = regionPathFromUrl(url);
    if (!regionPath) continue;
    const raw = f.properties['iso3166-1:alpha2'];
    const own = Array.isArray(raw) ? raw.filter((c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c)) : [];
    map.set(regionPath, { path: regionPath, url, own });
  }
  for (const r of map.values()) {
    let codes = r.own; let p = r.path;
    while (codes.length === 0 && p.includes('/')) { p = p.slice(0, p.lastIndexOf('/')); codes = map.get(p)?.own ?? []; }
    r.countries = [...new Set(codes)].sort();
  }
  for (const r of map.values()) delete r.own;
  return map;
}

/**
 * The `assign` field of scripts/regions.json -> Map<region path, { country, minus }>.
 * A region listed here covers several countries (or has no country code) but is attributed to `country`; the places that are also in the parts of `minus` are removed
 * (e.g. europe/ireland-and-northern-ireland -> IE, minus GB: Northern Ireland is already in the United Kingdom extract). `minus` is optional:
 * without it nothing is subtracted (e.g. europe/kosovo -> XK, a region that overlaps no other extract).
 */
export function parseAssignments(json) {
  const out = new Map();
  for (const [region, v] of Object.entries(json ?? {})) {
    const hasMinus = v?.minus !== undefined;
    if (!REGION_PATH_RE.test(region) || typeof v?.country !== 'string' || !/^[A-Z]{2}$/.test(v.country)
      || (hasMinus && (typeof v.minus !== 'string' || !/^[A-Z]{2}$/.test(v.minus) || v.minus === v.country))) {
      throw new Error(`regions.json: bad assign entry for ${region} (needs "country", and an optional different "minus", two-letter codes).`);
    }
    out.set(region, { country: v.country, minus: hasMinus ? v.minus : null });
  }
  return out;
}

/** The country a region is attributed to: its `assign` entry (Map value from parseAssignments), else its only country code; null if neither. */
export function regionCountry(info, assignment) {
  if (assignment) return assignment.country;
  return info.countries.length === 1 ? info.countries[0] : null;
}

/**
 * Groups the downloaded parts (region paths) by country.
 * @param assign optional Map from parseAssignments: such a region goes to its `country` even if the index lists several countries.
 *   The `minus` country must have at least one part in the same run, otherwise this throws (nothing could be subtracted).
 * @returns { byCountry: Map<country, string[]> (by country code, parts sorted by path), skipped: [{ region, reason, countries }], minus: Map<assigned region, minus country> }
 * A region that is not in the index is an error (typo or outdated index).
 */
export function groupPartsByCountry(regionMap, regionPaths, assign = new Map()) {
  const byCountry = new Map(); const skipped = []; const minus = new Map();
  for (const path of [...regionPaths].sort()) {
    const r = regionMap.get(path);
    if (!r) throw new Error(`Region ${path} is not in the Geofabrik index.`);
    const a = assign.get(path);
    const cc = a ? a.country : (r.countries.length === 1 ? r.countries[0] : null);
    if (cc !== null) {
      if (!byCountry.has(cc)) byCountry.set(cc, []);
      byCountry.get(cc).push(path);
      if (a?.minus) minus.set(path, a.minus);
    } else skipped.push({ region: path, countries: r.countries, reason: r.countries.length === 0 ? 'has no country code' : 'covers several countries' });
  }
  for (const [region, m] of minus) {
    if (!byCountry.get(m)?.length) throw new Error(`${region} is assigned to ${assign.get(region).country} minus ${m}, but no ${m} part is in this run - it would put ${m} places into ${assign.get(region).country}.`);
  }
  return { byCountry: new Map([...byCountry].sort((a, b) => (a[0] < b[0] ? -1 : 1))), skipped, minus };
}

/**
 * The region group (resolveRegionGroup) with the single-country rule applied: a region with 0 or >=2 country codes cannot be merged by country,
 * so it is left out (and reported) before anything is downloaded - unless `assign` names it.
 * @returns { regions: string[], skipped: [{ region, reason, countries }] }
 */
export function selectRegions(regionMap, spec, assign = new Map()) {
  const all = resolveRegionGroup(regionMap, spec);
  const regions = []; const skipped = [];
  for (const p of all) {
    const c = regionMap.get(p).countries;
    if (assign.has(p) || c.length === 1) regions.push(p);
    else skipped.push({ region: p, countries: c, reason: c.length === 0 ? 'has no country code' : 'covers several countries' });
  }
  for (const p of regions) {
    const a = assign.get(p);
    if (!a?.minus) continue;
    const covered = regions.some((q) => q !== p && (assign.get(q)?.country ?? (regionMap.get(q).countries.length === 1 ? regionMap.get(q).countries[0] : null)) === a.minus);
    if (!covered) throw new Error(`${p} is assigned to ${a.country} minus ${a.minus}, but the selection has no ${a.minus} region (add it, e.g. europe/united-kingdom).`);
  }
  return { regions, skipped };
}

/**
 * A group (regions.json) -> the region paths to download. Items: `regions` (explicit paths), `children` (the direct children of a parent);
 * `split`: the listed region is replaced by its children (e.g. the US state by state), `skip`: skipped regions (e.g. double coverage).
 */
export function resolveRegionGroup(regionMap, spec) {
  const must = (p) => { if (!regionMap.has(p)) throw new Error(`Region ${p} is not in the Geofabrik index.`); return p; };
  const childrenOf = (parent) => [...regionMap.keys()].filter((k) => k.startsWith(`${parent}/`) && !k.slice(parent.length + 1).includes('/')).sort();
  const split = new Set(spec.split ?? []); const skip = new Set(spec.skip ?? []);
  const out = [];
  const add = (p) => {
    if (skip.has(p) || out.includes(p)) return;
    if (split.has(p)) { for (const c of childrenOf(p)) add(c); } else out.push(p);
  };
  for (const p of spec.regions ?? []) add(must(p));
  for (const parent of spec.children ?? []) {
    const kids = childrenOf(parent);
    if (kids.length === 0) throw new Error(`There is no region under ${parent} in the Geofabrik index.`);
    for (const c of kids) add(c);
  }
  return out;
}
