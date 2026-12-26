// parks/scripts/parks-lib.mjs - the largest free circle inside public green areas, away from roads, water and other excluded features.
//
// Input: lines of `osmium export -f geojsonseq --geometry-types=linestring,polygon -u type_id` (one GeoJSON Feature per line; `id` is w<n> for a way
// as a line and a<n> for an area; `properties` are the OSM tags). Classification and radius selection are pure functions; the geometry
// (buffer, difference, maximum inscribed circle) is computed in PostGIS on TEMP tables of a scratch database (nothing is stored permanently).
// No other geometry library is used.
// Data: (c) OpenStreetMap contributors, ODbL - the output is a derived database.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';

export const ODBL_NOTICE = 'Park data: (c) OpenStreetMap contributors, ODbL (https://www.openstreetmap.org/copyright)';

// ---------- classification ----------

/** Public green areas (tag -> allowed values). `access=private|no` excludes any of them. */
export const PARK_TAGS = {
  leisure: ['park', 'garden', 'recreation_ground', 'common', 'nature_reserve', 'dog_park'],
  landuse: ['recreation_ground', 'village_green', 'grass', 'meadow'],
};
/** Roads of these types are NOT excluded (footpaths and cycle tracks). */
export const WALKABLE_HIGHWAYS = ['footway', 'path', 'cycleway', 'pedestrian', 'track'];
export const SCHOOL_AMENITIES = ['school', 'kindergarten'];
export const FOREST_TAGS = { landuse: ['forest'], natural: ['wood'] };

/** The `osmium tags-filter` expressions: green areas and everything that can exclude them. Referenced nodes/members are kept by osmium. */
export const OSMIUM_FILTERS = [
  `nwr/leisure=${PARK_TAGS.leisure.join(',')}`,
  `nwr/landuse=${[...PARK_TAGS.landuse, ...FOREST_TAGS.landuse].join(',')}`,
  `nwr/natural=water,wetland,${FOREST_TAGS.natural.join(',')}`,
  'w/natural=coastline', // the shore line; the sea itself comes from the water polygons (see loadSea)
  'nwr/waterway',
  'w/highway',
  'nwr/railway',
  `nwr/amenity=${SCHOOL_AMENITIES.join(',')}`,
  'nwr/leisure=playground',
  'nwr/access=private,no',
];

const isPrivate = (t) => t.access === 'private' || t.access === 'no';

/** @returns {string|null} the green area type (e.g. "leisure=park"), or null */
export function parkKind(tags) {
  if (!tags || isPrivate(tags)) return null;
  for (const [k, vals] of Object.entries(PARK_TAGS)) if (vals.includes(tags[k])) return `${k}=${tags[k]}`;
  return null;
}

/** The coastline is always a LINE (also a closed one: the inside of an island is land); it is classified apart from the other exclusions. */
export const isCoastline = (tags) => tags?.natural === 'coastline';

/** @returns {string|null} why the feature excludes its surroundings (water | wetland | road | railway | school | playground | forest | private), or null; see isCoastline for the coastline */
export function exclusionKind(tags) {
  if (!tags) return null;
  if (tags.natural === 'water' || tags.waterway) return 'water';
  if (tags.natural === 'wetland') return 'wetland';
  if (tags.highway && !WALKABLE_HIGHWAYS.includes(tags.highway)) return 'road';
  if (tags.railway) return 'railway';
  if (SCHOOL_AMENITIES.includes(tags.amenity)) return 'school';
  if (tags.leisure === 'playground') return 'playground';
  if (FOREST_TAGS.landuse.includes(tags.landuse) || FOREST_TAGS.natural.includes(tags.natural)) return 'forest';
  if (isPrivate(tags)) return 'private';
  return null;
}

/** Whether a closed way with these tags is an area (roads, railways and waterways stay lines unless they say `area=yes` / are a riverbank or dock). */
export function areaLike(tags) {
  if (tags.highway || tags.railway) return tags.area === 'yes';
  if (tags.waterway) return tags.waterway === 'riverbank' || tags.waterway === 'dock';
  return true;
}

/** osmium ids: w<n> = way (line), a<n> = area (even: closed way n/2, odd: multipolygon relation (n-1)/2). @returns { ref: 'way/123' | 'relation/456', area: boolean } or null */
export function parseOsmId(id) {
  const m = typeof id === 'string' ? /^([wa])([0-9]+)$/.exec(id) : null;
  if (!m) return null;
  const n = Number(m[2]);
  if (!Number.isSafeInteger(n)) return null;
  if (m[1] === 'w') return { ref: `way/${n}`, area: false };
  return { ref: n % 2 === 0 ? `way/${n / 2}` : `relation/${(n - 1) / 2}`, area: true };
}

// ---------- geometry -> WKT, distance ----------

const pt = (c) => `${c[0]} ${c[1]}`;
const ringWkt = (r) => `(${r.map(pt).join(', ')})`;
const polyWkt = (p) => `(${p.map(ringWkt).join(', ')})`;

/** GeoJSON geometry -> WKT (Polygon, MultiPolygon, LineString, MultiLineString) or null. */
export function geometryToWkt(g) {
  if (!g || !Array.isArray(g.coordinates)) return null;
  switch (g.type) {
    case 'Polygon': return `POLYGON${polyWkt(g.coordinates)}`;
    case 'MultiPolygon': return `MULTIPOLYGON(${g.coordinates.map(polyWkt).join(', ')})`;
    case 'LineString': return `LINESTRING${ringWkt(g.coordinates)}`;
    case 'MultiLineString': return `MULTILINESTRING(${g.coordinates.map(ringWkt).join(', ')})`;
    default: return null;
  }
}

/** Local planar projection (metres) around a centre: equirectangular, good to a fraction of a percent over 15 km. */
function localXY(center) {
  const k = Math.cos((center.lat * Math.PI) / 180);
  return (c) => [(c[0] - center.lon) * 111320 * k, (c[1] - center.lat) * 111320];
}

function segDist2(px, py, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len2));
  const ex = a[0] + t * dx - px, ey = a[1] + t * dy - py;
  return ex * ex + ey * ey;
}
function inRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance (m) from the centre to a Polygon / MultiPolygon: 0 if the centre is inside (and not in a hole); else the distance to the nearest edge. */
export function distanceToAreaM(center, geometry) {
  const proj = localXY(center);
  const polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  let best = Infinity;
  for (const poly of polys) {
    const rings = poly.map((r) => r.map(proj));
    if (inRing(0, 0, rings[0]) && !rings.slice(1).some((h) => inRing(0, 0, h))) return 0;
    for (const r of rings) for (let i = 1; i < r.length; i++) best = Math.min(best, segDist2(0, 0, r[i - 1], r[i]));
  }
  return Math.sqrt(best);
}

// ---------- GeoJSON lines -> { parks, excl } ----------

const cleanLine = (l) => l.replace(/^\u001e/, '').trim();

/**
 * Classifies exported features. Green areas come from the area form (a<n>) only. A feature that excludes its surroundings is taken once:
 * as an area if its tags say area (water, forest, school, ...), as a line otherwise (road, railway, waterway; a closed ring road stays a ring line,
 * although osmium also reports its inside as an area). A closed line whose tags say area is skipped (its area form is in the input); an unclosed one stays a line.
 * A green area is also an exclusion if its own tags say so; it keeps both roles.
 * A `natural=coastline` way is taken in its line form only (kind "coastline"); its area form counts for its other tags alone.
 * @param {Iterable<string>} lines
 * @param {{ lat: number, lon: number, radiusM: number }} [within] only green areas within this distance of the centre are kept (excluding features are not limited)
 * @returns {{ parks: {ref,name,kind,wkt,rel}[], excl: {ref,kind,wkt,rel,line}[], stats: { lines: number, bad: number } }}
 */
export function classifyGeoJsonLines(lines, within = null) {
  const parks = [], excl = [];
  const seen = new Set();
  const stats = { lines: 0, bad: 0 };
  for (const raw of lines) {
    const text = cleanLine(raw);
    if (text === '') continue;
    stats.lines++;
    let f;
    try { f = JSON.parse(text); } catch { stats.bad++; continue; }
    const id = parseOsmId(f?.id);
    const tags = f?.properties;
    const g = f?.geometry;
    if (!id) continue; // a node or a relation line: not used
    if (tags === null || typeof tags !== 'object' || !g) { stats.bad++; continue; }
    const isArea = g.type === 'Polygon' || g.type === 'MultiPolygon';
    const isLine = g.type === 'LineString' || g.type === 'MultiLineString';
    if (id.area !== isArea || (!isArea && !isLine)) { stats.bad++; continue; }
    const wkt = geometryToWkt(g);
    if (wkt === null) { stats.bad++; continue; }
    const ref = id.ref;
    const pk = id.area ? parkKind(tags) : null;
    let ek = exclusionKind(tags);
    if (ek) {
      const wantsArea = areaLike(tags);
      if (id.area && !wantsArea) ek = null; // a ring road etc.: its line form is used
      else if (!id.area && wantsArea) {
        const c = g.type === 'LineString' ? g.coordinates : null;
        const closedLine = c !== null && c.length >= 4 && c[0][0] === c[c.length - 1][0] && c[0][1] === c[c.length - 1][1];
        if (closedLine) ek = null; // the area form carries it
      }
    }
    if (pk && !seen.has(`p:${ref}`)) {
      if (!within || distanceToAreaM(within, g) <= within.radiusM) {
        seen.add(`p:${ref}`);
        parks.push({ ref, name: typeof tags.name === 'string' && tags.name.trim() !== '' ? tags.name.trim() : null, kind: pk, wkt, rel: false });
      }
    }
    if (ek && !seen.has(`e:${ref}`)) { seen.add(`e:${ref}`); excl.push({ ref, kind: ek, wkt, rel: false, line: !id.area }); }
    if (isLine && isCoastline(tags) && !seen.has(`c:${ref}`)) { seen.add(`c:${ref}`); excl.push({ ref, kind: 'coastline', wkt, rel: false, line: true }); }
  }
  const byRef = (a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
  parks.sort(byRef);
  excl.sort(byRef);
  return { parks, excl, stats };
}

// ---------- one feature table per region ----------

/**
 * Prepares one exported line for the region feature table. Returns { skip: true } for a line that cannot matter (a node, a footpath, an untagged area ...),
 * { bad: true } for an unusable one (the same checks as classifyGeoJsonLines), else { row: { id, props, geom } } (props and geom are JSON texts).
 * A line is kept when classifyGeoJsonLines could take a green area or an excluding feature from it, so the classification of the kept lines is unchanged.
 */
export function parseLoadableLine(raw) {
  const text = cleanLine(raw);
  if (text === '') return { empty: true, skip: true };
  let f;
  try { f = JSON.parse(text); } catch { return { bad: true }; }
  const id = parseOsmId(f?.id);
  if (!id) return { skip: true };
  const tags = f?.properties;
  const g = f?.geometry;
  if (tags === null || typeof tags !== 'object' || !g) return { bad: true };
  const isArea = g.type === 'Polygon' || g.type === 'MultiPolygon';
  const isLine = g.type === 'LineString' || g.type === 'MultiLineString';
  if (id.area !== isArea || (!isArea && !isLine) || geometryToWkt(g) === null) return { bad: true };
  if (!(id.area && parkKind(tags)) && !exclusionKind(tags) && !(isLine && isCoastline(tags))) return { skip: true };
  return { row: { id: f.id, props: JSON.stringify(tags), geom: JSON.stringify(g) } };
}

export const FEATURE_TABLE = 'osm_feat';
const LOAD_ROWS = 2000;
const LOAD_BYTES = 8 * 1024 * 1024;

/**
 * Loads the (async) lines of one region ONCE into an unlogged table of the scratch database (load order, id, props, geom) and indexes it (GiST on geom).
 * Streams: only one batch of rows is in memory. Drop it with dropFeatureTable. @returns { lines, loaded, bad, failed }
 */
export async function loadFeatureTable(client, lines, { log = () => {} } = {}) {
  await client.query(`DROP TABLE IF EXISTS ${FEATURE_TABLE}`);
  await client.query(`CREATE UNLOGGED TABLE ${FEATURE_TABLE} (seq bigint GENERATED ALWAYS AS IDENTITY, id text NOT NULL, props text NOT NULL, geom geometry(Geometry, 4326) NOT NULL)`);
  const stats = { lines: 0, loaded: 0, bad: 0, failed: 0 };
  let batch = [], bytes = 0;
  const insert = (rows) => client.query(
    `INSERT INTO ${FEATURE_TABLE} (id, props, geom) SELECT t.i, t.p, ST_SetSRID(ST_GeomFromGeoJSON(t.g), 4326) FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS t(i, p, g, n) ORDER BY t.n`,
    [rows.map((r) => r.id), rows.map((r) => r.props), rows.map((r) => r.geom)]);
  const flush = async () => {
    if (batch.length === 0) return;
    const rows = batch; batch = []; bytes = 0;
    try { await insert(rows); stats.loaded += rows.length; } catch {
      // one unusable geometry must not stop a country: retry row by row and skip the failing ones
      for (const r of rows) {
        try { await insert([r]); stats.loaded++; } catch (e) { stats.failed++; log(`  WARN feature ${r.id} skipped (${String(e.message).split('\n')[0]})`); }
      }
    }
  };
  let nextLog = 500000;
  for await (const raw of lines) {
    const r = parseLoadableLine(raw);
    if (r.empty) continue;
    stats.lines++;
    if (r.bad) stats.bad++;
    if (r.row) {
      batch.push(r.row); bytes += r.row.props.length + r.row.geom.length;
      if (batch.length >= LOAD_ROWS || bytes >= LOAD_BYTES) await flush();
    }
    if (stats.lines >= nextLog) { nextLog += 500000; log(`  ... ${stats.lines} lines read, ${stats.loaded} loaded`); }
  }
  await flush();
  await client.query(`SET maintenance_work_mem = '256MB'`);
  await client.query(`CREATE INDEX ${FEATURE_TABLE}_geom ON ${FEATURE_TABLE} USING gist (geom)`);
  await client.query(`ANALYZE ${FEATURE_TABLE}`);
  return stats;
}

export const dropFeatureTable = (client) => client.query(`DROP TABLE IF EXISTS ${FEATURE_TABLE}`);

/** The features whose bounding box meets `box` ([minLon, minLat, maxLon, maxLat]), in load order, as GeoJSON lines for classifyGeoJsonLines. */
export async function featureLinesInBox(client, box) {
  const r = await client.query(
    `SELECT id, props, ST_AsGeoJSON(geom, 7) AS g FROM ${FEATURE_TABLE} WHERE geom && ST_MakeEnvelope($1::float8, $2::float8, $3::float8, $4::float8, 4326) ORDER BY seq`, box);
  return r.rows.map((x) => `{"id":${JSON.stringify(x.id)},"properties":${x.props},"geometry":${x.g}}`);
}

// ---------- the sea ----------
// OSM has no area for the sea, only the coastline, and a regional extract holds only its own part of it. The sea therefore comes from the world-wide water polygons
// that are made from the OSM coastline (https://osmdata.openstreetmap.de, split version, EPSG:4326, ODbL): a file given to every build job.

export const SEA_TABLE = 'osm_sea';
export const SEA_TILE_VERTICES = 255;
const SEA_CELL_DEG = 10;

/** A box that reaches over the 180th meridian as its two halves within [-180, 180]; any other box as it is. */
export function splitBoxAtMeridian([w, s, e, n]) {
  if (w < -180) return [[w + 360, s, 180, n], [-180, s, e, n]];
  if (e > 180) return [[w, s, 180, n], [-180, s, e - 360, n]];
  return [[w, s, e, n]];
}

/** The boxes of a job grouped into the bounding boxes of 10 degree cells: the file is read for these instead of for one box around a scattered city list. */
export function seaLoadBoxes(boxes) {
  const cells = new Map();
  for (const [w, s, e, n] of boxes.flatMap(splitBoxAtMeridian)) {
    const key = `${Math.floor((w + e) / 2 / SEA_CELL_DEG)},${Math.floor((s + n) / 2 / SEA_CELL_DEG)}`;
    const c = cells.get(key);
    cells.set(key, c ? [Math.min(c[0], w), Math.min(c[1], s), Math.max(c[2], e), Math.max(c[3], n)] : [w, s, e, n]);
  }
  return [...cells.values()];
}

/** A postgres:// URL as the key=value string of ogr2ogr (GDAL appends its own keys to it) and the password, which goes by environment variable. */
export function ogrPgTarget(pgUrl) {
  const u = new URL(pgUrl);
  const quote = (v) => `'${String(v).replace(/[\\']/g, '\\$&')}'`;
  const keys = { host: u.hostname, port: u.port, dbname: decodeURIComponent(u.pathname.slice(1)), user: decodeURIComponent(u.username) };
  return { dsn: `PG:${Object.entries(keys).filter(([, v]) => v !== '').map(([k, v]) => `${k}=${quote(v)}`).join(' ')}`, env: u.password ? { PGPASSWORD: decodeURIComponent(u.password) } : {} };
}

/** Runs a GDAL or unzip command; a missing program, a failure or an "ERROR" line of GDAL (it does not always set the exit code) is an error. @returns stdout */
function runTool(cmd, args, run, env = {}) {
  const r = run(cmd, args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  if (r.error?.code === 'ENOENT') throw new Error(`${cmd} was not found. Install: apt-get install -y ${cmd === 'unzip' ? 'unzip' : 'gdal-bin'}`);
  if (r.error) throw r.error;
  const stderr = String(r.stderr ?? '').trim();
  if (r.status !== 0 || /^ERROR\b/m.test(stderr)) throw new Error(`${cmd} failed (exit code ${r.status}): ${stderr.slice(0, 1000)}`);
  return String(r.stdout ?? '');
}

function findVectorFile(dir) {
  const found = readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.(shp|gpkg)$/i.test(f)).sort();
  if (found.length !== 1) throw new Error(`The sea archive must hold exactly one .shp or .gpkg file, found ${found.length}.`);
  return path.join(dir, found[0]);
}

/**
 * Loads the water polygons that meet the boxes of the job's cities ONCE into an unlogged, indexed table of the scratch database, cut into small pieces.
 * `file`: a .zip holding one shapefile / GeoPackage (unpacked into `workDir`, removed afterwards), or a file GDAL reads. An unreadable, empty or projected input is an error;
 * no polygon near the cities is not (a landlocked country). Drop the table with dropSeaTable. @returns the number of pieces loaded
 */
export async function loadSea(client, pgUrl, file, boxes, { workDir, run = spawnSync } = {}) {
  if (!existsSync(file)) throw new Error(`The sea file does not exist: ${file}`);
  const unpacked = /\.zip$/i.test(file) ? mkdtempSync(path.join(workDir, 'sea-')) : null;
  const raw = `${SEA_TABLE}_src`;
  try {
    let src = file;
    if (unpacked) { runTool('unzip', ['-q', '-o', file, '-d', unpacked], run); src = findVectorFile(unpacked); }
    const layer = /^1: (\S+)/m.exec(runTool('ogrinfo', ['-ro', '-q', src], run))?.[1];
    if (!layer) throw new Error(`No layer found in the sea file ${file}.`);
    const info = runTool('ogrinfo', ['-ro', '-so', src, layer], run);
    const total = Number(/^Feature Count: (\d+)/m.exec(info)?.[1] ?? 0);
    const extent = /^Extent: \(([-\d.]+), ([-\d.]+)\) - \(([-\d.]+), ([-\d.]+)\)/m.exec(info)?.slice(1).map(Number);
    if (!(total > 0) || !extent) throw new Error(`The sea file ${file} holds no polygon.`);
    if (extent[0] < -180.001 || extent[1] < -90.001 || extent[2] > 180.001 || extent[3] > 90.001) throw new Error(`The sea file ${file} is not in longitude / latitude (EPSG:4326): extent ${extent.join(', ')}.`);
    // a spatial index next to the unpacked shapefile makes the reads by box fast; a file of the caller is not touched
    if (unpacked && /\.shp$/i.test(src)) runTool('ogrinfo', ['-q', src, '-sql', `CREATE SPATIAL INDEX ON "${layer}"`], run);
    await dropSeaTable(client);
    await client.query(`CREATE UNLOGGED TABLE ${raw} (src_fid bigint, geom geometry(Geometry, 4326))`);
    const target = ogrPgTarget(pgUrl);
    for (const [w, s, e, n] of seaLoadBoxes(boxes)) {
      runTool('ogr2ogr', ['--config', 'PG_USE_COPY', 'YES', '-f', 'PostgreSQL', target.dsn, src, '-append', '-nln', raw,
        '-dialect', 'OGRSQL', '-sql', `SELECT FID AS src_fid FROM "${layer}"`, '-spat', String(w), String(s), String(e), String(n)], run, target.env);
    }
    await client.query(`CREATE UNLOGGED TABLE ${SEA_TABLE} (seq bigint GENERATED ALWAYS AS IDENTITY, geom geometry(Geometry, 4326) NOT NULL)`);
    // a polygon met by two cells is taken once
    await client.query(`INSERT INTO ${SEA_TABLE} (geom) SELECT ST_Subdivide(ST_CollectionExtract(ST_MakeValid(geom), 3), ${SEA_TILE_VERTICES})
      FROM (SELECT DISTINCT ON (src_fid) src_fid, geom FROM ${raw} ORDER BY src_fid) u ORDER BY src_fid`);
    await client.query(`CREATE INDEX ${SEA_TABLE}_geom ON ${SEA_TABLE} USING gist (geom)`);
    await client.query(`ANALYZE ${SEA_TABLE}`);
    return Number((await client.query(`SELECT count(*) AS n FROM ${SEA_TABLE}`)).rows[0].n);
  } finally {
    await client.query(`DROP TABLE IF EXISTS ${raw}`).catch(() => {});
    if (unpacked) rmSync(unpacked, { recursive: true, force: true });
  }
}

export const dropSeaTable = (client) => client.query(`DROP TABLE IF EXISTS ${SEA_TABLE}`);

/** The sea within `box` ([minLon, minLat, maxLon, maxLat], may reach over the 180th meridian) as excluding features for computeCircles. */
export async function seaFeaturesInBox(client, box) {
  const out = [];
  for (const part of splitBoxAtMeridian(box)) {
    const env = `ST_MakeEnvelope($1::float8, $2::float8, $3::float8, $4::float8, 4326)`;
    const r = await client.query(`SELECT ST_AsText((ST_Dump(ST_CollectionExtract(ST_Intersection(geom, ${env}), 3))).geom) AS wkt FROM ${SEA_TABLE} WHERE geom && ${env} ORDER BY seq`, part);
    for (const x of r.rows) out.push({ ref: 'sea', kind: 'sea', wkt: x.wkt, rel: false, line: false });
  }
  return out;
}

// ---------- PostGIS ----------

/** Output rounding: the circle stays inside the remainder after rounding. */
export const OUT_FORMAT = { centerDecimals: 6, radiusDecimals: 1, radiusShrinkM: 0.2 };
const round = (x, d) => { const f = 10 ** d; return Math.round(x * f) / f; };
export const formatRadius = (r) => Math.floor((r - OUT_FORMAT.radiusShrinkM) * 10 ** OUT_FORMAT.radiusDecimals) / 10 ** OUT_FORMAT.radiusDecimals;

/** Azimuthal equidistant projection (metres) centred on the city. */
export const projString = (lat, lon) => `+proj=aeqd +lat_0=${lat} +lon_0=${lon} +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs`;

/** Bounding box [minLon, minLat, maxLon, maxLat] of the circle of `radiusM` around the centre, widened by `marginM`. */
export function cityBbox({ lat, lon }, radiusM, marginM = 0) {
  const r = radiusM + marginM;
  const dLat = r / 111320;
  const dLon = r / (111320 * Math.cos((lat * Math.PI) / 180));
  const f = (x) => Math.round(x * 1e7) / 1e7;
  return [f(lon - dLon), f(lat - dLat), f(lon + dLon), f(lat + dLat)];
}

/** True when a PostgreSQL error is a cancelled statement (statement_timeout). */
export const isStatementTimeout = (err) => err?.code === '57014';

/** The `n` features with the most points (for the log of a city that hit the timeout). @returns { ref, role, points }[] */
export function largestFeatures(features, n = 5) {
  return [...features.parks, ...features.excl]
    .map((f) => ({ ref: f.ref, role: f.kind, points: (f.wkt.match(/,/g)?.length ?? 0) + 1 }))
    .sort((a, b) => b.points - a.points || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
    .slice(0, n);
}

/** Widens a [minLon, minLat, maxLon, maxLat] box by `marginM` metres on every side. */
function widenBbox([w, s, e, n], marginM) {
  const dLat = marginM / 111320;
  const dLon = marginM / (111320 * Math.cos((((s + n) / 2) * Math.PI) / 180));
  return [w - dLon, s - dLat, e + dLon, n + dLat];
}

/** Total size in bytes of the WKT texts of a feature list (what is sent to PostGIS). */
export const wktBytes = (feats) => feats.reduce((n, f) => n + Buffer.byteLength(f.wkt ?? ''), 0);

const BATCH = 4000;
async function insertFeatures(client, table, feats, withLine) {
  for (let i = 0; i < feats.length; i += BATCH) {
    const b = feats.slice(i, i + BATCH);
    if (withLine) {
      await client.query(`INSERT INTO ${table} (ref, kind, wkt, rel, line) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bool[], $5::bool[])`,
        [b.map((f) => f.ref), b.map((f) => f.kind), b.map((f) => f.wkt), b.map((f) => f.rel), b.map((f) => f.line)]);
    } else {
      await client.query(`INSERT INTO ${table} (ref, name, kind, wkt, rel) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::bool[])`,
        [b.map((f) => f.ref), b.map((f) => f.name), b.map((f) => f.kind), b.map((f) => f.wkt), b.map((f) => f.rel)]);
    }
  }
}

/**
 * One city, one transaction, TEMP tables (ON COMMIT DROP): nothing is stored permanently.
 * Green areas are cut to `clipBbox` (when given): only the part of a park that lies where the excluding features were loaded can hold a circle.
 * The excluding features are cut (in the projected plane) to `loadBbox` before they are buffered, so a huge lake or reserve costs no more than its part near the city;
 * `loadBbox` must be wider than `clipBbox` by more than the buffer (default: `clipBbox` widened by exclusionBufferM + 25 m; null: no cut). Nothing is cut without a `clipBbox`.
 * The sea is not derived here: it comes in `features.excl` (kind "sea", see seaFeaturesInBox) and is excluded like water. All circles of all green areas are returned (the per-city limit is applied by the merge),
 * with the raw names (ensureUniqueNames runs at the end of the merge).
 * @param client pg client of a scratch database with PostGIS
 * @param {{ lat: number, lon: number }} city
 * @param {{ parks: object[], excl: object[] }} features output of classifyGeoJsonLines
 * @param {{ minAreaM2: number, exclusionBufferM: number }} params
 * @param {number} minRadiusM smallest accepted circle radius
 * @param {{ clipBbox?: number[], loadBbox?: number[]|null, statementTimeoutMs?: number }} [opts] statementTimeoutMs > 0: every statement of the city is cancelled after that long (the error has code 57014, see isStatementTimeout)
 * @returns {{ circles: { name: string|null, center: [number, number], radiusM: number, ref: string, areaM2: number, clearanceM: number|null }[], stats: object }}
 */
export async function computeCircles(client, city, features, params, minRadiusM, { clipBbox = null, loadBbox, statementTimeoutMs = 0 } = {}) {
  const proj = projString(city.lat, city.lon);
  const margin = params.exclusionBufferM + 25;
  const cutBox = clipBbox && loadBbox !== null ? (loadBbox ?? widenBbox(clipBbox, margin)) : null;
  await client.query('BEGIN');
  try {
    if (statementTimeoutMs > 0) await client.query(`SELECT set_config('statement_timeout', $1::text, true)`, [String(Math.round(statementTimeoutMs))]); // local to this transaction
    await client.query(`CREATE TEMP TABLE cp_park (ref text, name text, kind text, wkt text, rel bool) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE cp_ex (ref text, kind text, wkt text, rel bool, line bool) ON COMMIT DROP`);
    await insertFeatures(client, 'cp_park', features.parks, false);
    await insertFeatures(client, 'cp_ex', features.excl, true);
    const parkGeom = `ST_MakeValid(ST_Transform(ST_SetSRID(CASE WHEN rel THEN ST_BuildArea(ST_UnaryUnion(ST_GeomFromText(wkt))) ELSE ST_GeomFromText(wkt) END, 4326), $1::text))`;
    const clipped = clipBbox ? `ST_Intersection(${parkGeom}, ST_Transform(ST_MakeEnvelope($2::float8, $3::float8, $4::float8, $5::float8, 4326), $1::text))` : parkGeom;
    await client.query(
      `CREATE TEMP TABLE cp_p ON COMMIT DROP AS
       SELECT ref, name, kind, g, ST_Area(g) AS area FROM (
         SELECT ref, name, kind, ST_Multi(ST_CollectionExtract(${clipped}, 3)) AS g FROM cp_park OFFSET 0) s
       WHERE g IS NOT NULL AND NOT ST_IsEmpty(g)`, clipBbox ? [proj, ...clipBbox] : [proj]);
    await client.query(`CREATE INDEX ON cp_p USING gist (g)`);
    // gd: the whole feature (only for the free distance); g: the part of it that can reach a green area, which is buffered. Cutting comes before the buffer, in the same plane,
    // so near the green areas nothing changes. Features within the box are not touched.
    const env = cutBox ? `ST_Envelope(ST_Transform(ST_MakeEnvelope($3::float8, $4::float8, $5::float8, $6::float8, 4326), $1::text))` : null;
    const cut = env ? `CASE WHEN gd @ ${env} THEN ST_MakeValid(gd) ELSE ST_MakeValid(ST_Intersection(CASE WHEN ST_IsValid(gd) THEN gd ELSE ST_MakeValid(gd) END, ${env})) END` : 'ST_MakeValid(gd)';
    await client.query(
      `CREATE TEMP TABLE cp_e ON COMMIT DROP AS
       SELECT ref, kind, gd, g, ST_Buffer(g, $2::float8) AS gb FROM (
         SELECT ref, kind, gd, ${cut} AS g FROM (
           SELECT ref, kind, ST_Transform(ST_SetSRID(
             CASE WHEN rel THEN (CASE WHEN line THEN ST_GeomFromText(wkt) ELSE ST_BuildArea(ST_UnaryUnion(ST_GeomFromText(wkt))) END) ELSE ST_GeomFromText(wkt) END, 4326), $1::text) AS gd
           FROM cp_ex OFFSET 0) r
         WHERE gd IS NOT NULL AND NOT ST_IsEmpty(gd) OFFSET 0) s`, [proj, params.exclusionBufferM, ...(cutBox ?? [])]);
    await client.query(`CREATE INDEX ON cp_e USING gist (gb)`);
    await client.query(`CREATE INDEX ON cp_e USING gist (gd)`);

    const total = Number((await client.query(`SELECT count(*) AS n FROM cp_p`)).rows[0].n);
    const stats = { parksFound: total, belowMinArea: 0, fullyExcluded: 0, tooSmall: 0, kept: 0 };

    // park minus the buffered excluding features, computed ONCE per park (a big city has parks that meet thousands of buffers: the union and the difference are the costly part)
    await client.query(
      `CREATE TEMP TABLE cp_rem ON COMMIT DROP AS
       SELECT ref, name, kind, area,
              ST_Difference(g, COALESCE((SELECT ST_Union(e.gb) FROM cp_e e WHERE e.gb && b.g), ST_GeomFromText('POLYGON EMPTY'))) AS g
       FROM (SELECT ref, name, kind, g, area FROM cp_p WHERE area >= $1 OFFSET 0) b`, [params.minAreaM2]);
    stats.belowMinArea = total - Number((await client.query(`SELECT count(*) AS n FROM cp_rem`)).rows[0].n);

    // per piece the maximum inscribed circle, per park the largest radius
    const res = await client.query(
      `WITH comp AS (
         SELECT r.ref, r.name, r.kind, r.area, (ST_Dump(r.g)).geom AS g FROM cp_rem r WHERE NOT ST_IsEmpty(r.g)),
       circ AS (
         SELECT c.ref, c.name, c.kind, c.area, mic.center, mic.radius
         FROM comp c, LATERAL (SELECT center, radius FROM ST_MaximumInscribedCircle(c.g)) mic
         WHERE ST_Area(c.g) >= pi() * $1::float8 * $1::float8),
       best AS (SELECT DISTINCT ON (ref) ref, name, kind, area, center, radius FROM circ ORDER BY ref, radius DESC)
       SELECT b.ref, b.name, b.kind, b.area, b.radius,
              ST_X(ST_Transform(b.center, $2::text, 4326)) AS lon, ST_Y(ST_Transform(b.center, $2::text, 4326)) AS lat,
              (SELECT min(ST_Distance(b.center, e.gd)) FROM cp_e e WHERE ST_DWithin(b.center, e.gd, 300)) AS clearance
       FROM best b ORDER BY b.area DESC, b.ref`, [minRadiusM, proj]);
    const withCircle = new Map(res.rows.map((r) => [r.ref, r]));
    const remainingRefs = (await client.query(`SELECT ref, ST_IsEmpty(g) AS empty FROM cp_rem`)).rows;
    for (const r of remainingRefs) if (!withCircle.has(r.ref)) { if (r.empty) stats.fullyExcluded++; else stats.tooSmall++; }
    await client.query('COMMIT');

    const all = res.rows.filter((r) => Number(r.radius) >= minRadiusM).map((r) => ({
      name: r.name, // an unnamed green area has name null
      center: [round(Number(r.lon), OUT_FORMAT.centerDecimals), round(Number(r.lat), OUT_FORMAT.centerDecimals)],
      radiusM: formatRadius(Number(r.radius)), ref: r.ref, areaM2: Math.round(Number(r.area)),
      clearanceM: r.clearance === null ? null : Math.round((Number(r.clearance) - Number(r.radius)) * 10) / 10,
    }));
    const fitting = all.filter((c) => c.radiusM >= minRadiusM);
    stats.tooSmall += res.rows.length - fitting.length;
    stats.kept = fitting.length;
    return { circles: fitting, stats };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

// ---------- merging, de-duplication, output ----------

const byAreaThenRef = (a, b) => b.areaM2 - a.areaM2 || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

/** A name shared by several circles of a city gets the OSM reference appended (null names stay null). */
export function ensureUniqueNames(circles) {
  const count = new Map();
  for (const c of circles) if (c.name !== null) count.set(c.name, (count.get(c.name) ?? 0) + 1);
  return circles.map((c) => (c.name !== null && count.get(c.name) > 1 && !c.name.endsWith(`(${c.ref})`) ? { ...c, name: `${c.name} (${c.ref})` } : c));
}

/** The `maxPerCity` largest circles of every city (largest area first, then ref). @returns {{ byCity, dropped: number }} */
export function capPerCity(byCity, maxPerCity) {
  let dropped = 0;
  const out = {};
  for (const [id, list] of Object.entries(byCity)) {
    out[id] = [...list].sort(byAreaThenRef).slice(0, maxPerCity);
    dropped += list.length - out[id].length;
  }
  return { byCity: out, dropped };
}

/** The identity of a circle: its OSM `ref`; a circle without a ref is identified by its centre and radius. */
export const circleKey = (c) => (c.ref ? `ref:${c.ref}` : `at:${c.center?.[0]},${c.center?.[1]}:${c.radiusM}`);

/**
 * Merges the results of several region parts (a city can come from more than one part, e.g. a city on the border of two US states):
 * per city the union of the circles of all parts, one per circle (same `ref`, or without a ref the same centre and radius; for one `ref` the larger radius wins),
 * largest area first. Nothing is cut off here: the per-city limit (capPerCity) comes after shared parks have been given to the nearest city. A part in which the city is empty or missing adds nothing, so it never removes the circles of another part.
 * @param {Record<string, object[]>[]} parts @returns Record<cityId, circles>
 */
export function mergeParts(parts) {
  const ids = [...new Set(parts.flatMap((p) => Object.keys(p)))].sort();
  const out = {};
  for (const id of ids) {
    const byKey = new Map();
    for (const p of parts) for (const c of p[id] ?? []) { const k = circleKey(c); const cur = byKey.get(k); if (!cur || c.radiusM > cur.radiusM) byKey.set(k, c); }
    out[id] = [...byKey.values()].sort(byAreaThenRef);
  }
  return out;
}

/**
 * The city circles of the part files for mergeParts: a city that hit the statement timeout in a part has no usable result there (its empty list must not stand for
 * "no park"), so it is left out of that part. @returns { circles: Record<cityId, circles>[], timedOut: Map<cityId, string[] regions> }
 */
export function partsForMerge(parts) {
  const timedOut = new Map();
  const circles = parts.map((p) => {
    const o = {};
    for (const [id, v] of Object.entries(p.cities)) {
      if (v.stats?.timeout) { if (!timedOut.has(id)) timedOut.set(id, []); timedOut.get(id).push(p.region); } else o[id] = v.circles;
    }
    return o;
  });
  return { circles, timedOut };
}

/**
 * A green area that lies in the radius of several cities stays with the city whose centre is nearest to the circle (ties: the smaller city id).
 * @param {Record<string, object[]>} byCity @param {Map<string, [number, number]>} centers city id -> [lon, lat]
 * @returns {{ byCity: Record<string, object[]>, dropped: number }}
 */
export function dedupeSharedParks(byCity, centers) {
  const dist2 = (id, c) => {
    const [lon, lat] = centers.get(id);
    const k = Math.cos((lat * Math.PI) / 180);
    return ((c.center[0] - lon) * k) ** 2 + (c.center[1] - lat) ** 2;
  };
  const owner = new Map(); // ref -> { id, d }
  for (const id of Object.keys(byCity).sort()) {
    for (const c of byCity[id]) {
      const d = dist2(id, c);
      const cur = owner.get(circleKey(c));
      if (!cur || d < cur.d) owner.set(circleKey(c), { id, d });
    }
  }
  const out = {}; let dropped = 0;
  for (const [id, circles] of Object.entries(byCity)) {
    out[id] = circles.filter((c) => { const keep = owner.get(circleKey(c)).id === id; if (!keep) dropped++; return keep; });
  }
  return { byCity: out, dropped };
}

// ---------- cleaning: the exclusion list and circles with the same centre ----------
export const PARK_REF_RE = /^(way|relation)\/[1-9]\d*$/;

/** The exclusion list (scripts/parks-exclude.json: `excludeRefs` = [{ ref, reason }]) -> Set of refs. A malformed entry is an error. */
export function parseParkExcludeList(json) {
  const bad = (what) => { throw new Error(`parks-exclude.json: ${what}`); };
  if (json === null || typeof json !== 'object' || !Array.isArray(json.excludeRefs)) bad('excludeRefs must be a list of { "ref": "way/123", "reason": "..." } entries.');
  return new Set(json.excludeRefs.map((e, i) => {
    if (e === null || typeof e !== 'object' || typeof e.ref !== 'string' || !PARK_REF_RE.test(e.ref)) bad(`entry ${i + 1} (${JSON.stringify(e)}): "ref" must look like way/123 or relation/456.`);
    if (typeof e.reason !== 'string' || e.reason.trim() === '') bad(`entry ${i + 1} (${e.ref}): a non-empty "reason" is required.`);
    return e.ref;
  }));
}

/** The exclusion list of a file; a missing file is an empty list. */
export const readParkExcludeFile = (file) => (existsSync(file) ? parseParkExcludeList(JSON.parse(readFileSync(file, 'utf-8'))) : new Set());

/** Listed refs that are neither in a data file of `dataDir` nor were just removed (a wrong identifier, or a circle that an earlier run already removed). */
export function unknownExcludeRefs(excludeRefs, dataDir, removedRefs = new Set()) {
  const unknown = new Set([...excludeRefs].filter((r) => !removedRefs.has(r)));
  if (unknown.size === 0 || !existsSync(dataDir)) return [...unknown];
  for (const f of readdirSync(dataDir).filter((n) => n.endsWith('.json'))) {
    for (const list of Object.values(JSON.parse(readFileSync(path.join(dataDir, f), 'utf-8')).cities)) for (const c of list) unknown.delete(c.ref);
  }
  return [...unknown];
}

/** The order of preference among circles with one centre: named, then the larger radius, then the smaller OSM number, then the element type. */
function preferredFirst(a, b) {
  const [typeA = '', numA = Infinity] = a.ref?.split('/') ?? [];
  const [typeB = '', numB = Infinity] = b.ref?.split('/') ?? [];
  return Number(Boolean(b.name)) - Number(Boolean(a.name)) || b.radiusM - a.radiusM || Number(numA) - Number(numB) || (typeA < typeB ? -1 : typeA > typeB ? 1 : 0);
}

/**
 * Drops the excluded circles, then keeps one circle per centre within a city (the same rounded coordinate pair as written to the file).
 * The kept circles stay in their order; the same circle in another city is not affected.
 * @returns {{ byCity: Record<string, object[]>, excluded: number, sameCenter: number, removedRefs: Set<string> }} removedRefs: the excluded refs that were found
 */
export function cleanParks(byCity, excludeRefs = new Set()) {
  const out = {}; const removedRefs = new Set(); let excluded = 0, sameCenter = 0;
  for (const [id, circles] of Object.entries(byCity)) {
    const listed = circles.filter((c) => { const hit = excludeRefs.has(c.ref); if (hit) { excluded++; removedRefs.add(c.ref); } return !hit; });
    const best = new Map();
    for (const c of listed) {
      const key = `${c.center[0]},${c.center[1]}`;
      const cur = best.get(key);
      if (!cur || preferredFirst(c, cur) < 0) best.set(key, c);
    }
    const kept = new Set(best.values());
    out[id] = listed.filter((c) => kept.has(c));
    sameCenter += listed.length - out[id].length;
  }
  return { byCity: out, excluded, sameCenter, removedRefs };
}

/** The version: the existing file's if the cities did not change, one higher if they did, 1 without a file. */
export function nextVersion(existing, cities) {
  if (!existing) return 1;
  return JSON.stringify(existing.cities) === JSON.stringify(cities) ? existing.version : existing.version + 1;
}

/** @param {Record<string, object[]>} byCity circles with name, center, radiusM, ref @returns the file object (every processed city is listed, an empty list = no suitable area) */
export function buildCountryFile(existing, country, byCity) {
  const cities = {};
  for (const id of Object.keys(byCity).sort()) cities[id] = byCity[id].map((c) => ({ name: c.name, center: c.center, radiusM: c.radiusM, source: 'osm', ref: c.ref }));
  return { version: nextVersion(existing, cities), country, source: ODBL_NOTICE, cities };
}

/** Deterministic text: cities sorted by id, one circle per line. */
export function renderCountryFile(data) {
  const ids = Object.keys(data.cities).sort();
  const blocks = ids.map((id) => {
    const parks = data.cities[id];
    if (parks.length === 0) return `    ${JSON.stringify(id)}: []`;
    const body = parks.map((p) => `      ${JSON.stringify({ name: p.name, center: p.center, radiusM: p.radiusM, source: p.source, ...(p.ref ? { ref: p.ref } : {}) })}`);
    return `    ${JSON.stringify(id)}: [\n${body.join(',\n')}\n    ]`;
  });
  return `{\n  "version": ${data.version},\n  "country": ${JSON.stringify(data.country)},\n  "source": ${JSON.stringify(data.source)},\n  "cities": {\n${blocks.join(',\n')}\n  }\n}\n`;
}

// ---------- parameters and city lists ----------

/** @throws if the parameters are not four positive numbers */
export function validateParams(p) {
  for (const k of ['minAreaM2', 'exclusionBufferM', 'maxPerCity', 'minRadiusM']) {
    if (typeof p?.[k] !== 'number' || !Number.isFinite(p[k]) || p[k] <= 0) throw new Error(`params: "${k}" must be a positive number.`);
  }
  if (!Number.isInteger(p.maxPerCity)) throw new Error('params: "maxPerCity" must be an integer.');
  return p;
}

/** A city list: [[id, lon, lat, radiusM], ...] with unique ids. @returns {{ id, lon, lat, radiusM }[]} */
export function parseCityList(list) {
  if (!Array.isArray(list)) throw new Error('The city list must be an array of [id, lon, lat, radiusM].');
  const seen = new Set();
  return list.map((row, i) => {
    if (!Array.isArray(row) || row.length !== 4) throw new Error(`City #${i}: expected [id, lon, lat, radiusM].`);
    const [id, lon, lat, radiusM] = row;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`City #${i}: bad id.`);
    if (seen.has(id)) throw new Error(`City ${id}: duplicate id.`);
    seen.add(id);
    if (![lon, lat, radiusM].every(Number.isFinite) || Math.abs(lon) > 180 || Math.abs(lat) > 90 || radiusM <= 0) throw new Error(`City ${id}: bad coordinates or radius.`);
    return { id, lon, lat, radiusM };
  });
}

/** Scratch-database guard: only a database whose name says it is a throw-away one (scratch / tmp / temp / parks) is accepted; the default databases are refused. */
export function assertScratchDatabase(url) {
  let name;
  try { name = decodeURIComponent(new URL(url).pathname.replace(/^\//, '')); } catch { throw new Error('The connection string cannot be parsed (its content is not printed).'); }
  if (!name) throw new Error('The connection string has no database name.');
  if (['postgres', 'template0', 'template1'].includes(name) || !/(scratch|tmp|temp|parks)/.test(name)) {
    throw new Error(`GUARD: "${name}" does not look like a scratch database - use a throw-away PostGIS database whose name contains scratch, tmp, temp or parks.`);
  }
  return name;
}

// ---------- split regions (bounding box) and sharding ----------

/** Geofabrik regions that are cut into sub-regions (the `split` lists of all groups in scripts/regions.json). */
export function splitParents(regionsJson) {
  return [...new Set(Object.values(regionsJson?.groups ?? {}).flatMap((g) => g.split ?? []))].sort();
}

/** True when `region` is a sub-region of a split parent (e.g. north-america/us/california of north-america/us): its extract holds only part of its country. */
export const isSplitRegion = (region, parents) => parents.some((p) => region.startsWith(`${p}/`));

/**
 * The bounding boxes of the header of `osmium fileinfo -j` output: header.boxes, each "(minLon,minLat,maxLon,maxLat)" or an array of four numbers.
 * @returns {number[][]} [minLon, minLat, maxLon, maxLat] boxes; an error when there is none or one is unusable (no guessing).
 */
export function parsePbfBoxes(fileinfo) {
  const raw = fileinfo?.header?.boxes;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('The PBF header has no bounding box (osmium fileinfo header.boxes is empty), so the cities of this split region cannot be selected.');
  return raw.map((b) => {
    const nums = Array.isArray(b) ? b.map(Number) : String(b).replace(/[()\s]/g, '').split(',').map(Number);
    if (nums.length !== 4 || !nums.every(Number.isFinite) || nums[0] > nums[2] || nums[1] > nums[3] || Math.abs(nums[1]) > 90 || Math.abs(nums[3]) > 90) {
      throw new Error(`Unusable bounding box in the PBF header: ${JSON.stringify(b)}`);
    }
    return nums;
  });
}

/** The bounding boxes of the header of a PBF (`osmium fileinfo -j`). */
export function readPbfBoxes(pbf, run = spawnSync) {
  const r = run('osmium', ['fileinfo', '-j', pbf], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error?.code === 'ENOENT') throw new Error(`osmium was not found. Install: apt-get install -y osmium-tool, then run: osmium fileinfo -j ${pbf}`);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`osmium failed (osmium fileinfo, exit code ${r.status}): ${String(r.stderr ?? '').trim()}`);
  let info;
  try { info = JSON.parse(r.stdout); } catch { throw new Error('osmium fileinfo -j printed no valid JSON.'); }
  return parsePbfBoxes(info);
}

/**
 * The cities that can touch a part of the world: a city counts when the circle of its radius plus `marginM` meets one of the boxes
 * (equivalent to: its centre is in the box widened by radius + margin). A city on the border is therefore in the parts on both sides.
 */
export function citiesInBoxes(cities, boxes, marginM) {
  return cities.filter((c) => {
    const [w, s, e, n] = cityBbox(c, c.radiusM, marginM);
    return boxes.some(([bw, bs, be, bn]) => w <= be && e >= bw && s <= bn && n >= bs);
  });
}

/** "k/N" -> { k, n } (1 <= k <= n, both whole numbers). */
export function parseShard(text) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(text));
  if (!m || Number(m[1]) > Number(m[2])) throw new Error('--shard must be k/N with 1 <= k <= N (whole numbers), e.g. 2/3.');
  return { k: Number(m[1]), n: Number(m[2]) };
}

/** Shard k of n: cities sorted by id (deterministic), every n-th one starting with the k-th. The shards of one list are disjoint and together complete. */
export function selectShard(cities, k, n) {
  return [...cities].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).filter((_, i) => i % n === k - 1);
}

/** The number of shards for `cityCount` cities with at most `maxPerJob` per job (1 = no sharding). */
export function shardCount(cityCount, maxPerJob) {
  if (!Number.isInteger(maxPerJob) || maxPerJob < 1) throw new Error('maxCitiesPerJob must be a positive whole number.');
  return Math.max(1, Math.ceil(cityCount / maxPerJob));
}

/**
 * The city limit of one job for a country: its own entry in `maxCitiesPerJobByCountry`, else the global `maxCitiesPerJob` (the parks-config.json fields).
 * @throws if the applicable value is not a positive whole number
 */
export function maxCitiesFor({ maxCitiesPerJob, maxCitiesPerJobByCountry = {} }, country) {
  const own = Object.hasOwn(maxCitiesPerJobByCountry, country);
  const max = own ? maxCitiesPerJobByCountry[country] : maxCitiesPerJob;
  if (!Number.isInteger(max) || max < 1) throw new Error(`${own ? `maxCitiesPerJobByCountry.${country}` : 'maxCitiesPerJob'} must be a positive whole number.`);
  return max;
}

/** The part file name (without .json) of a region; with a shard it carries it: <region part>--s<k>of<n>. */
export const shardedPartName = (basePart, shard) => (shard ? `${basePart}--s${shard.k}of${shard.n}` : basePart);

/**
 * The job matrix of the plan: one entry per kept region {region, url, part}; a region that is the only region of its country and whose city list is longer than
 * its limit (`maxPerJobByCountry`, else `maxPerJob`; see maxCitiesFor) becomes several entries with `shard: k, shards: N` (and a part name with the shard). Split sub-regions are not sharded (the build selects their cities by bounding box);
 * a country with several regions in the run is not sharded either. Entries without a shard are exactly the former ones.
 * @param keep [{ line: "<region>\t<url>", country }] @param cityCount (country) => number of cities in its list
 * @param maxPerJobByCountry optional { <country>: limit } overrides of maxPerJob
 */
export function buildMatrix(keep, { cityCount, maxPerJob, maxPerJobByCountry, splitParentList = [], partName }) {
  const limits = { maxCitiesPerJob: maxPerJob, maxCitiesPerJobByCountry: maxPerJobByCountry };
  const perCountry = new Map();
  for (const k of keep) perCountry.set(k.country, (perCountry.get(k.country) ?? 0) + 1);
  const include = [];
  for (const k of keep) {
    const [region, url] = k.line.split('\t');
    const base = { region, url, part: partName(region) };
    const n = isSplitRegion(region, splitParentList) || perCountry.get(k.country) > 1 ? 1 : shardCount(cityCount(k.country), maxCitiesFor(limits, k.country));
    if (n === 1) { include.push(base); continue; }
    for (let i = 1; i <= n; i++) include.push({ ...base, part: shardedPartName(base.part, { k: i, n }), shard: i, shards: n });
  }
  return { include };
}
