// node --test test/*.test.mjs
// Sea, wetland, the cut of excluding features and the order of the merge. Invented geometry only. The PostGIS tests need a scratch database
// (PARKS_TEST_DATABASE_URL or PARKS_DATABASE_URL; its name contains scratch, tmp, temp or parks) and `npm ci --prefix parks`; without them they are skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyGeoJsonLines, parseLoadableLine, OSMIUM_FILTERS, cityBbox, mergeParts, dedupeSharedParks, capPerCity, largestFeatures, assertScratchDatabase,
} from '../parks/scripts/parks-lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- invented scenes (metres around a centre) ----------
const CITY = { id: 'x', lat: 47.5, lon: 19.05, radiusM: 2500 };
const P = (x, y, c = CITY) => [Math.round((c.lon + x / (111320 * Math.cos((c.lat * Math.PI) / 180))) * 1e7) / 1e7, Math.round((c.lat + y / 111320) * 1e7) / 1e7];
const xOf = (lon, c = CITY) => (lon - c.lon) * 111320 * Math.cos((c.lat * Math.PI) / 180);
const rect = (cx, cy, w, h) => [P(cx - w / 2, cy - h / 2), P(cx + w / 2, cy - h / 2), P(cx + w / 2, cy + h / 2), P(cx - w / 2, cy + h / 2), P(cx - w / 2, cy - h / 2)];
const line = (id, tags, pts) => JSON.stringify({ type: 'Feature', id, properties: tags, geometry: { type: 'LineString', coordinates: pts } });
const poly = (id, tags, ...rings) => JSON.stringify({ type: 'Feature', id, properties: tags, geometry: { type: 'Polygon', coordinates: rings } });
/** A closed way the way osmium exports it: the line form and the area form. */
const area = (n, tags, ring) => [line(`w${n}`, tags, ring), poly(`a${2 * n}`, tags, ring)];
const park = (n, cx, cy, w, h, tags = {}) => area(n, { leisure: 'park', ...tags }, rect(cx, cy, w, h));
const coast = (n, ...pts) => line(`w${n}`, { natural: 'coastline' }, pts.map(([x, y]) => P(x, y)));
const PARAMS = { minAreaM2: 5000, exclusionBufferM: 15, maxPerCity: 10, minRadiusM: 28 };

// ---------- classification (no database) ----------
test('classification: the coastline is always a line, also when closed; its area form keeps only the other tags', () => {
  const ring = rect(0, 0, 500, 500);
  const feats = classifyGeoJsonLines([...area(1, { natural: 'coastline' }, ring), ...area(2, { natural: 'coastline', leisure: 'park' }, ring), ...area(3, { natural: 'coastline', access: 'private' }, ring)]);
  assert.deepEqual(feats.excl.map((e) => [e.ref, e.kind, e.line]), [['way/1', 'coastline', true], ['way/2', 'coastline', true], ['way/3', 'coastline', true], ['way/3', 'private', false]]);
  assert.deepEqual(feats.parks.map((p) => p.ref), ['way/2']);
});

test('classification: wetland is an excluding area; the loader and the osmium filter keep wetland and coastline', () => {
  const feats = classifyGeoJsonLines(area(4, { natural: 'wetland' }, rect(0, 0, 100, 100)));
  assert.deepEqual(feats.excl.map((e) => [e.ref, e.kind, e.line]), [['way/4', 'wetland', false]]);
  assert.ok(parseLoadableLine(coast(5, [0, 0], [10, 10])).row);
  assert.ok(parseLoadableLine(area(4, { natural: 'wetland' }, rect(0, 0, 100, 100))[1]).row);
  assert.ok(parseLoadableLine(poly('a10', { natural: 'coastline' }, rect(0, 0, 10, 10))).skip);
  assert.ok(OSMIUM_FILTERS.includes('w/natural=coastline'));
  assert.ok(OSMIUM_FILTERS.some((f) => /^nwr\/natural=.*wetland/.test(f)));
});

test('largestFeatures: by number of points', () => {
  const feats = classifyGeoJsonLines([...park(1, 0, 0, 100, 100), coast(2, [0, 0], [1, 1]), line('w3', { highway: 'primary' }, [P(0, 0), P(1, 0), P(2, 0), P(3, 0), P(4, 0), P(5, 0)])]);
  assert.deepEqual(largestFeatures(feats, 2), [{ ref: 'way/3', role: 'road', points: 6 }, { ref: 'way/1', role: 'leisure=park', points: 5 }]);
});

// ---------- PostGIS ----------
const PG_URL = process.env.PARKS_TEST_DATABASE_URL ?? process.env.PARKS_DATABASE_URL;

async function withDb(t, fn) {
  if (!PG_URL) { t.skip('needs PostGIS: set PARKS_TEST_DATABASE_URL (a scratch database)'); return; }
  let pg, lib, build;
  try { pg = (await import('../parks/node_modules/pg/lib/index.js')).default; lib = await import('../parks/scripts/parks-lib.mjs'); build = await import('../parks/scripts/build-parks.mjs'); } catch (e) { t.skip(`needs the pg package (npm ci --prefix parks): ${e.message}`); return; }
  assertScratchDatabase(PG_URL);
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS postgis');
    const run = (lines, opts = {}, city = CITY) => lib.computeCircles(client, city, classifyGeoJsonLines(lines, city), PARAMS, PARAMS.minRadiusM, { clipBbox: cityBbox(city, city.radiusM, 0), ...opts });
    await fn({ client, run, lib, build });
  } finally { await client.end(); }
}
const byRef = (r) => Object.fromEntries(r.circles.map((c) => [c.ref, c]));
const geo = (r) => r.circles.map((c) => [c.ref, c.center, c.radiusM, c.areaM2]);

// ---------- the sea: invented water polygons stand for the world-wide ones ----------
const have = (cmd) => !spawnSync(cmd, ['--version']).error;
const geojson = (dir, name, ...polys) => {
  const file = path.join(dir, `${name}.geojson`);
  writeFileSync(file, JSON.stringify({ type: 'FeatureCollection', features: polys.map((rings) => ({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: rings } })) }));
  return file;
};
const seaRect = (cx, cy, w, h) => [rect(cx, cy, w, h)];

/** Loads the sea file and the features the way a region job does, and computes one city with processCity. */
async function seaRun({ client, lib, build }, file, lines, city = CITY) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-sea-'));
  const log = console.log; console.log = () => {};
  try {
    await lib.loadSea(client, PG_URL, file, [cityBbox(city, city.radiusM, 40)], { workDir: dir });
    await lib.loadFeatureTable(client, lines);
    return await build.processCity({ client, city, params: PARAMS, statementTimeoutMs: 0, sea: true });
  } finally { console.log = log; await lib.dropFeatureTable(client); await lib.dropSeaTable(client); }
}
const withSea = (t, fn) => (have('ogr2ogr') ? withDb(t, fn) : t.skip('needs ogr2ogr (gdal-bin)'));
const tmp = () => mkdtempSync(path.join(tmpdir(), 'parks-seafile-'));

test('sea: a half-sea park keeps its circle on the land, a park fully in the sea has none', (t) => withSea(t, async (db) => {
  const file = geojson(tmp(), 'sea', seaRect(5000, 0, 10000, 10000)); // the sea is east of x = 0
  const r = await seaRun(db, file, [coast(100, [0, -3000], [0, 3000]), ...park(1, 0, 0, 600, 300), ...park(2, 800, 0, 400, 400), ...park(3, -800, 0, 400, 400)]);
  const c = byRef(r);
  assert.ok(c['way/1'] && xOf(c['way/1'].center[0]) < -c['way/1'].radiusM - 14, JSON.stringify(c['way/1']));
  assert.equal(c['way/2'], undefined);
  assert.ok(c['way/3']);
  assert.ok(r.stats.seaPieces >= 1);
}));

test('sea: an island (a hole in the sea polygon) keeps its park', (t) => withSea(t, async (db) => {
  const file = geojson(tmp(), 'sea', [rect(0, 0, 8000, 8000), rect(0, 0, 600, 600).reverse()]);
  const r = await seaRun(db, file, [...park(1, 0, 0, 300, 300), ...park(2, 1000, 0, 300, 300)]);
  assert.deepEqual(r.circles.map((c) => c.ref), ['way/1']);
  assert.ok(r.circles[0].radiusM > 100);
}));

test('sea: the coastline of the far shore is missing from the extract, the sea polygons are complete: the parks on land keep their circles', (t) => withSea(t, async (db) => {
  // a river mouth 400 m wide; the extract has only the eastern shore, and that line ends in the middle of the box
  const file = geojson(tmp(), 'sea', seaRect(0, 0, 400, 10000));
  const r = await seaRun(db, file, [coast(100, [200, -3000], [200, 0]), ...park(1, 800, 0, 400, 400), ...park(2, -800, 0, 400, 400), ...park(3, 800, 900, 300, 300), ...park(4, 0, 0, 200, 200)]);
  assert.deepEqual(r.circles.map((c) => c.ref).sort(), ['way/1', 'way/2', 'way/3']);
}));

test('sea: the buffer reaches from the sea polygon onto the land even without a coastline line', (t) => withSea(t, async (db) => {
  const lines = park(1, 0, 0, 400, 400);
  const dry = await seaRun(db, geojson(tmp(), 'far', seaRect(20000, 0, 100, 100)), lines);
  const wet = await seaRun(db, geojson(tmp(), 'sea', seaRect(5000, 0, 10000, 10000)), lines);
  assert.equal(dry.stats.seaPieces, 0);
  assert.ok(Math.abs(wet.circles[0].radiusM - (200 - 15) / 2) < 1, String(wet.circles[0].radiusM));
}));

test('sea: a box in open water has no circle', (t) => withSea(t, async (db) => {
  const r = await seaRun(db, geojson(tmp(), 'sea', seaRect(0, 0, 50000, 50000)), [...park(1, 0, 0, 400, 400), ...park(2, 1500, 1500, 400, 400)]);
  assert.deepEqual(r.circles, []);
  assert.equal(r.stats.fullyExcluded, 2);
}));

test('sea: a city next to the 180th meridian gets the sea on both sides of it', (t) => withSea(t, async (db) => {
  const city = { id: 'm', lat: 0, lon: 179.995, radiusM: 2500 };
  const file = geojson(tmp(), 'sea', [[[-180, -1], [-179.9, -1], [-179.9, 1], [-180, 1], [-180, -1]]]); // only beyond the meridian
  const lines = area(1, { leisure: 'park' }, [[179.996, -0.002], [180, -0.002], [180, 0.002], [179.996, 0.002], [179.996, -0.002]]);
  const dry = await seaRun(db, geojson(tmp(), 'far', seaRect(0, 0, 10, 10)), lines, city);
  const wet = await seaRun(db, file, lines, city);
  assert.ok(wet.stats.seaPieces >= 1);
  assert.ok(wet.circles[0].radiusM < dry.circles[0].radiusM - 5, JSON.stringify([dry.circles, wet.circles]));
}));

test('seaLoadBoxes / splitBoxAtMeridian: a scattered city list is read by cells, a box over the meridian in two parts', async (t) => {
  const lib = await import('../parks/scripts/parks-lib.mjs');
  assert.deepEqual(lib.splitBoxAtMeridian([179.9, 1, 180.1, 2]).map((b) => b.map((x) => Math.round(x * 10) / 10)), [[179.9, 1, 180, 2], [-180, 1, -179.9, 2]]);
  assert.deepEqual(lib.splitBoxAtMeridian([1, 2, 3, 4]), [[1, 2, 3, 4]]);
  assert.deepEqual(lib.seaLoadBoxes([[1, 1, 2, 2], [3, 3, 4, 4], [-122, 37, -121, 38]]), [[1, 1, 4, 4], [-122, 37, -121, 38]]);
  assert.deepEqual(lib.seaLoadBoxes([]), []);
});

test('sea: a zip with a shapefile is loaded; broken, empty, projected and missing files are errors', (t) => withSea(t, async ({ client, lib }) => {
  if (!have('zip') || !have('unzip')) { t.skip('needs zip and unzip'); return; }
  const dir = tmp();
  mkdirSync(path.join(dir, 'shp', 'water'), { recursive: true });
  const src = geojson(dir, 'sea', seaRect(0, 0, 1000, 1000), seaRect(100000, 0, 1000, 1000));
  assert.equal(spawnSync('ogr2ogr', ['-f', 'ESRI Shapefile', path.join(dir, 'shp', 'water', 'water_polygons.shp'), src]).status, 0);
  assert.equal(spawnSync('zip', ['-qr', path.join(dir, 'water.zip'), 'water'], { cwd: path.join(dir, 'shp') }).status, 0);
  const work = path.join(dir, 'work'); mkdirSync(work);
  const boxes = [cityBbox(CITY, 2500, 40)];
  const load = (file) => lib.loadSea(client, PG_URL, file, boxes, { workDir: work });
  assert.equal(await load(path.join(dir, 'water.zip')), 1, 'only the polygon near the city');
  assert.equal((await lib.seaFeaturesInBox(client, boxes[0])).length, 1);
  assert.deepEqual(readdirSync(work), [], 'the unpacked copy is removed');
  writeFileSync(path.join(dir, 'broken.zip'), 'not a zip');
  await assert.rejects(load(path.join(dir, 'broken.zip')), /unzip failed/);
  writeFileSync(path.join(dir, 'broken.shp'), 'not a shapefile');
  await assert.rejects(load(path.join(dir, 'broken.shp')), /ogrinfo failed/);
  await assert.rejects(load(geojson(dir, 'empty')), /holds no polygon/);
  await assert.rejects(load(geojson(dir, 'metres', [[[0, 0], [500000, 0], [500000, 500000], [0, 0]]])), /EPSG:4326/);
  await assert.rejects(load(path.join(dir, 'missing.zip')), /does not exist/);
  await lib.dropSeaTable(client);
}));

test('region mode: --sea or --no-sea is required; the whole chain runs with both', (t) => {
  if (!PG_URL) { t.skip('needs PostGIS: set PARKS_TEST_DATABASE_URL (a scratch database)'); return; }
  if (!have('osmium') || !have('ogr2ogr')) { t.skip('needs osmium-tool and gdal-bin'); return; }
  const dir = tmp();
  mkdirSync(path.join(dir, 'cities'));
  const script = (f) => path.join(ROOT, 'parks/scripts', f);
  assert.equal(spawnSync('node', [script('make-sample.mjs'), '--out', path.join(dir, 's.osm'), '--sea-out', path.join(dir, 'sea.geojson')]).status, 0);
  assert.equal(spawnSync('osmium', ['sort', path.join(dir, 's.osm'), '-o', path.join(dir, 's.osm.pbf')]).status, 0);
  writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ features: [{ properties: { urls: { pbf: 'https://download.geofabrik.de/europe/hungary-latest.osm.pbf' }, 'iso3166-1:alpha2': ['HU'] } }] }));
  writeFileSync(path.join(dir, 'cities', 'HU.json'), JSON.stringify([['a-city', 19.05, 47.5, 2500]]));
  const run = (...extra) => spawnSync('node', [script('build-parks.mjs'), '--region', 'europe/hungary', '--index', path.join(dir, 'index.json'), '--pbf', path.join(dir, 's.osm.pbf'),
    '--parts-dir', path.join(dir, 'parts'), '--cities-dir', path.join(dir, 'cities'), '--work-dir', path.join(dir, 'tmp'), '--pg-url', PG_URL, ...extra], { encoding: 'utf-8' });
  const part = () => JSON.parse(readFileSync(path.join(dir, 'parts', 'europe__hungary.json'), 'utf-8')).cities['a-city'];
  const neither = run();
  assert.equal(neither.status, 1);
  assert.match(neither.stderr, /--sea <water polygons file> or --no-sea/);
  assert.equal(run('--sea', path.join(dir, 'none.zip')).status, 1);
  writeFileSync(path.join(dir, 'bad.zip'), 'x');
  assert.equal(run('--sea', path.join(dir, 'bad.zip')).status, 1);
  const dry = run('--no-sea');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stderr, /WARNING: --no-sea/);
  // the park lies across the coastline at x = -1300 m: without the sea the circle may be in its western half
  const east = (c) => (c.center[0] - 19.05) * 111320 * Math.cos((47.5 * Math.PI) / 180) - c.radiusM;
  const without = part().circles.find((c) => c.ref === 'way/1015');
  assert.ok(east(without) < -1300, JSON.stringify(without));
  const wet = run('--sea', path.join(dir, 'sea.geojson'));
  assert.equal(wet.status, 0, wet.stderr);
  assert.match(wet.stdout, /sea: [1-9]\d* pieces/);
  const withIt = part().circles.find((c) => c.ref === 'way/1015');
  assert.ok(east(withIt) >= -1300 + 15 - 1, JSON.stringify(withIt));
});

test('PostGIS: a wetland excludes like water', (t) => withDb(t, async ({ run }) => {
  const dry = await run(park(1, 0, 0, 400, 400));
  const wet = await run([...park(1, 0, 0, 400, 400), ...area(2, { natural: 'wetland' }, rect(100, 0, 200, 400)), ...park(3, 900, 0, 300, 300), ...area(4, { natural: 'wetland' }, rect(900, 0, 400, 400))]);
  assert.deepEqual(wet.circles.map((c) => c.ref), ['way/1']);
  assert.ok(wet.circles[0].radiusM < dry.circles[0].radiusM - 50);
  assert.ok(xOf(wet.circles[0].center[0]) < -wet.circles[0].radiusM);
}));

/** A lake far larger than the box: a ring of `n` points, radius about 20 km, its edge wiggling past the parks. */
function hugeLake(n, edgeX = 150) {
  const R = 20000, cx = edgeX + R;
  const ring = Array.from({ length: n }, (_, i) => { const a = (2 * Math.PI * i) / n; const r = R + 40 * Math.sin(i / 7); return P(cx + r * Math.cos(a), r * Math.sin(a)); });
  ring.push(ring[0]);
  return ring;
}

test('PostGIS: cutting the excluding features to the box gives the same circles as not cutting them', (t) => withDb(t, async ({ run }) => {
  const lines = [...area(100, { natural: 'water' }, hugeLake(20000)), ...park(1, 0, 0, 600, 600), ...park(2, -900, 900, 400, 300), ...park(3, 150, -1200, 500, 500), ...park(4, 2400, 0, 500, 500),
    line('w5', { highway: 'primary' }, [P(-9000, 80), P(9000, 80)]), ...area(6, { landuse: 'forest' }, rect(-900, 5900, 400, 10000))];
  const cut = await run(lines);
  const uncut = await run(lines, { loadBbox: null });
  assert.ok(cut.circles.length >= 3);
  assert.deepEqual(cut.circles, uncut.circles);
  assert.deepEqual(cut.stats, uncut.stats);
}));

test('PostGIS: cut and uncut agree on random scenes', (t) => withDb(t, async ({ run }) => {
  let seed = 7;
  const rnd = (a, b) => { seed = (seed * 48271) % 2147483647; return a + (seed / 2147483647) * (b - a); };
  for (let k = 0; k < 8; k++) {
    const lines = [];
    for (let i = 1; i <= 15; i++) lines.push(...park(i, rnd(-2000, 2000), rnd(-2000, 2000), rnd(80, 500), rnd(80, 500)));
    for (let i = 100; i < 112; i++) lines.push(line(`w${i}`, { highway: 'primary' }, [P(rnd(-6000, 6000), rnd(-6000, 6000)), P(rnd(-2500, 2500), rnd(-2500, 2500))]));
    for (let i = 200; i < 204; i++) lines.push(...area(i, { natural: 'water' }, rect(rnd(-4000, 4000), rnd(-4000, 4000), rnd(200, 4000), rnd(200, 4000))));
    const cut = await run(lines), uncut = await run(lines, { loadBbox: null });
    assert.deepEqual(cut.circles, uncut.circles, `scene ${k}`);
  }
}));

test('PostGIS: computeCircles returns every circle (no per-city limit) with raw names', (t) => withDb(t, async ({ run }) => {
  const lines = [];
  for (let i = 0; i < 14; i++) lines.push(...park(i + 1, -2000 + (i % 7) * 600, i < 7 ? 0 : 600, 200 + i * 5, 200, { name: 'Green' }));
  const r = await run(lines);
  assert.equal(r.circles.length, 14);
  assert.ok(r.circles.every((c) => c.name === 'Green'));
}));

test('PostGIS: a city that times out logs its five largest features', (t) => withDb(t, async ({ client, build, lib }) => {
  await lib.loadFeatureTable(client, [...area(100, { natural: 'water' }, hugeLake(100000)), ...park(1, 0, 0, 600, 600)]);
  const warned = []; const warn = console.warn, log = console.log; console.warn = (m) => warned.push(m); console.log = () => {};
  let r;
  try { r = await build.processCity({ client, city: CITY, params: PARAMS, statementTimeoutMs: 1 }); } finally { console.warn = warn; console.log = log; await lib.dropFeatureTable(client); }
  assert.equal(r.stats.timeout, 1);
  assert.ok(warned.some((m) => /most points: way\/100 \(water, 100001 points\); way\/1 \(leisure=park, 5 points\)/.test(m)), warned.join('\n'));
}));

// ---------- the order of the merge (no database, needs pg for the import of build-parks.mjs) ----------
const circle = (ref, areaM2, center, name = null) => ({ name, center, radiusM: 50, ref, areaM2, clearanceM: null });
async function loadBuild(t) {
  try { return await import('../parks/scripts/build-parks.mjs'); } catch (e) { t.skip(`build-parks.mjs needs the pg package (npm ci --prefix parks): ${e.message}`); return null; }
}
const quiet = (fn) => { const w = console.warn, l = console.log; console.warn = () => {}; console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

/** A big city whose ten largest parks are nearer to its neighbour, and two smaller parks of its own. */
function bigCityScene(bigId, smallId) {
  const cities = [{ id: bigId, lon: 0, lat: 0, radiusM: 9000 }, { id: smallId, lon: 0.1, lat: 0, radiusM: 2500 }];
  const shared = Array.from({ length: 10 }, (_, i) => circle(`way/${i + 1}`, 100000 - i, [0.08 + i / 10000, 0]));
  const own = [circle('way/11', 900, [-0.01, 0]), circle('way/12', 800, [-0.02, 0])];
  return { cities, big: [...shared, ...own], small: shared };
}

test('merge order: shared parks go to the nearest city first, the limit comes after (either city id order)', async (t) => {
  const build = await loadBuild(t); if (!build) return;
  for (const [bigId, smallId] of [['a-big', 'b-small'], ['b-big', 'a-small']]) {
    const { cities, big, small } = bigCityScene(bigId, smallId);
    const centers = new Map(cities.map((c) => [c.id, [c.lon, c.lat]]));
    // the former order (limit first) leaves the big city empty
    const old = dedupeSharedParks(capPerCity(mergeParts([{ [bigId]: big, [smallId]: small }]), 10).byCity, centers).byCity;
    assert.deepEqual(old[bigId], []);
    const dir = mkdtempSync(path.join(tmpdir(), 'parks-order-'));
    const r = quiet(() => build.buildCountry({ country: 'US', parts: [{ region: 'r', country: 'US', cities: { [bigId]: { circles: big, stats: {} }, [smallId]: { circles: small, stats: {} } } }],
      cities, params: { maxPerCity: 10 }, dataDir: path.join(dir, 'data'), outDir: path.join(dir, 'out') }));
    assert.deepEqual(r.file.cities[bigId].map((c) => c.ref), ['way/11', 'way/12']);
    assert.equal(r.file.cities[smallId].length, 10);
    assert.equal(r.stats.droppedByMaxPerCity, 0);
  }
});

test('merge: the union of parts with more circles than the limit, the largest kept, names made unique only among the kept ones', async (t) => {
  const build = await loadBuild(t); if (!build) return;
  const cities = [{ id: 'x', lon: 0, lat: 0, radiusM: 2500 }];
  const c = (i, name) => circle(`way/${i}`, 10000 - i, [i / 10000, 0], name);
  const part = (region, list) => ({ region, country: 'US', cities: { x: { circles: list, stats: {} } } });
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-union-'));
  const r = quiet(() => build.buildCountry({ country: 'US', parts: [part('a', [c(1, 'Green'), c(3, null), c(5, 'Twin')]), part('b', [c(2, 'Twin'), c(4, null), c(6, 'Green'), c(2, 'Twin')])],
    cities, params: { maxPerCity: 4 }, dataDir: path.join(dir, 'data'), outDir: path.join(dir, 'out') }));
  assert.deepEqual(r.file.cities.x.map((x) => [x.ref, x.name]), [['way/1', 'Green'], ['way/2', 'Twin'], ['way/3', null], ['way/4', null]]);
  assert.equal(r.stats.droppedByMaxPerCity, 2);
});

test('merge --patch: shared parks are not taken from an untouched city, the limit applies to the new cities only', async (t) => {
  const build = await loadBuild(t); if (!build) return;
  const { cities, big, small } = bigCityScene('a-big', 'b-small');
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-patch-'));
  const args = { country: 'US', cities, params: { maxPerCity: 10 }, dataDir: path.join(dir, 'data'), outDir: path.join(dir, 'out') };
  quiet(() => build.buildCountry({ ...args, parts: [{ region: 'r', country: 'US', cities: { 'b-small': { circles: small, stats: {} } } }] }));
  const before = readFileSync(path.join(dir, 'data', 'US.json'), 'utf-8').split('\n').filter((l) => /way\//.test(l));
  const r = quiet(() => build.buildCountry({ ...args, patch: true, parts: [{ region: 'r', country: 'US', cities: { 'a-big': { circles: [...big, circle('way/13', 700, [-0.03, 0])], stats: {} } } }] }));
  assert.deepEqual(r.file.cities['a-big'].map((c) => c.ref), ['way/11', 'way/12', 'way/13']);
  const after = readFileSync(path.join(dir, 'data', 'US.json'), 'utf-8');
  for (const l of before) assert.ok(after.includes(l.replace(/,$/, '')), l);
});

test('merge summary: before and after, empty and timed-out cities; written to GITHUB_STEP_SUMMARY, and allow-shrink', async (t) => {
  if (!(await loadBuild(t))) return;
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-summary-'));
  for (const d of ['parts', 'cities', 'data']) mkdirSync(path.join(dir, d));
  writeFileSync(path.join(dir, 'cities', 'HU.json'), JSON.stringify([['x', 0, 0, 2500], ['y', 1, 0, 2500]]));
  writeFileSync(path.join(dir, 'params.json'), JSON.stringify(PARAMS));
  writeFileSync(path.join(dir, 'data', 'HU.json'), JSON.stringify({ version: 1, country: 'HU', source: 's', cities: { x: [1, 2, 3].map((i) => ({ name: null, center: [0, i], radiusM: 30, source: 'osm', ref: `way/${i}` })), y: [] } }));
  writeFileSync(path.join(dir, 'parts', 'p.json'), JSON.stringify({ region: 'r', country: 'HU', cities: { x: { circles: [circle('way/1', 9000, [0, 0])], stats: {} }, y: { circles: [], stats: { timeout: 1 } } } }));
  const summary = path.join(dir, 'summary.md');
  const run = (...extra) => spawnSync('node', [path.join(ROOT, 'parks/scripts/build-parks.mjs'), '--merge', '--parts-dir', path.join(dir, 'parts'), '--cities-dir', path.join(dir, 'cities'),
    '--data-dir', path.join(dir, 'data'), '--out-dir', path.join(dir, 'out'), '--params', path.join(dir, 'params.json'), ...extra], { encoding: 'utf-8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  const stopped = run();
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr, /less than half/);
  assert.match(readFileSync(summary, 'utf-8'), /\| HU \(FAILED, not written\) \| 3 \| 3 \| 1 \| 1 \| 0 \|/);
  writeFileSync(summary, '');
  const ok = run('--allow-shrink');
  assert.equal(ok.status, 0, ok.stderr);
  const text = readFileSync(summary, 'utf-8');
  assert.match(text, /\| HU \| 3 \| 1 \| 1 \| 1 \|/);
  assert.match(text, /- HU: y/);
  assert.match(ok.stdout, /## Parks merge/);
});

test('partial-run log: at most 40 circles per city, with the number of all', async (t) => {
  const build = await loadBuild(t); if (!build) return;
  const lines = build.circleLogLines('x', Array.from({ length: 45 }, (_, i) => circle(`way/${i + 1}`, 1000 + i, [19, 47], 'N')));
  assert.equal(lines.length, 41);
  assert.match(lines[0], /45 candidate circles, the 40 largest areas \(sea pieces 0\)/);
  assert.match(build.circleLogLines('x', [], { seaPieces: 3 })[0], /sea pieces 3\)/);
  assert.match(lines[1], /way\/45 "N" center 47,19 \(lat,lon\) radius 50 m area 1044 m2/);
});

test('merge summary: the cities that lost all circles are listed', async (t) => {
  const build = await loadBuild(t); if (!build) return;
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-lost-'));
  for (const d of ['parts', 'cities', 'data']) mkdirSync(path.join(dir, d));
  const ids = ['a-kept', 'b-empty', 'c-lost', 'd-new'];
  writeFileSync(path.join(dir, 'cities', 'HU.json'), JSON.stringify(ids.map((id, i) => [id, i, 0, 2500])));
  writeFileSync(path.join(dir, 'params.json'), JSON.stringify(PARAMS));
  const old = (i) => [{ name: null, center: [i, 0], radiusM: 30, source: 'osm', ref: `way/${i + 1}` }];
  writeFileSync(path.join(dir, 'data', 'HU.json'), JSON.stringify({ version: 1, country: 'HU', source: 's', cities: { 'a-kept': old(0), 'b-empty': old(1), 'c-lost': old(2), 'd-new': [] } }));
  const city = (circles) => ({ circles, stats: {} });
  writeFileSync(path.join(dir, 'parts', 'p.json'), JSON.stringify({ region: 'r', country: 'HU', cities: { 'a-kept': city([circle('way/1', 9000, [0, 0])]), 'b-empty': city([]), 'c-lost': city([]), 'd-new': city([]) } }));
  const summary = path.join(dir, 'summary.md');
  const run = spawnSync('node', [path.join(ROOT, 'parks/scripts/build-parks.mjs'), '--merge', '--parts-dir', path.join(dir, 'parts'), '--cities-dir', path.join(dir, 'cities'),
    '--data-dir', path.join(dir, 'data'), '--out-dir', path.join(dir, 'out'), '--params', path.join(dir, 'params.json'), '--allow-shrink'], { encoding: 'utf-8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  assert.equal(run.status, 0, run.stderr);
  const text = readFileSync(summary, 'utf-8');
  assert.match(text, /\| HU \| 3 \| 1 \| 3 \| 0 \| 2 \|/);
  assert.match(text, /Cities that lost all circles:\n- HU: 2\n  - b-empty, c-lost\n/);
});

test('merge summary: the list of lost cities is cut to the limit, the number stays complete', async (t) => {
  const build = await loadBuild(t); if (!build) return;
  const ids = Array.from({ length: 7 }, (_, i) => `c${i}`);
  const text = build.mergeSummary([{ country: 'HU', before: 9, after: 1, empty: 6, timedOut: [], lost: ids }], 5);
  assert.match(text, /\| HU \| 9 \| 1 \| 6 \| 0 \| 7 \|/);
  assert.match(text, /- HU: 7\n  - c0, c1, c2, c3, c4\n  - \.\.\. and 2 more/);
});
