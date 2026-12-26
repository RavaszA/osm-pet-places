// node --test test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parsePbfBoxes, readPbfBoxes, citiesInBoxes, parseShard, selectShard, shardCount, shardedPartName, buildMatrix, splitParents, isSplitRegion,
  mergeParts, capPerCity, partsForMerge, circleKey, dedupeSharedParks, maxCitiesFor, parseCityList,
} from '../parks/scripts/parks-lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const circle = (ref, radiusM, areaM2, center = [0, 0], name = null) => ({ name, center, radiusM, ref, areaM2, clearanceM: null });

// ---- bounding box of a split region ----
test('parsePbfBoxes: osmium string and array forms; no box is an error', () => {
  assert.deepEqual(parsePbfBoxes({ header: { boxes: ['(-124.4,32.5,-114.1,42.0)'] } }), [[-124.4, 32.5, -114.1, 42]]);
  assert.deepEqual(parsePbfBoxes({ header: { boxes: [[1, 2, 3, 4], '(5, 6, 7, 8)'] } }), [[1, 2, 3, 4], [5, 6, 7, 8]]);
  assert.throws(() => parsePbfBoxes({ header: { boxes: [] } }), /no bounding box/);
  assert.throws(() => parsePbfBoxes({ header: {} }), /no bounding box/);
  assert.throws(() => parsePbfBoxes({}), /no bounding box/);
  assert.throws(() => parsePbfBoxes({ header: { boxes: ['(1,2,3)'] } }), /Unusable/);
  assert.throws(() => parsePbfBoxes({ header: { boxes: ['(5,2,3,4)'] } }), /Unusable/);
});

test('readPbfBoxes: runs osmium fileinfo -j and reports its failures', () => {
  const ok = (cmd, args) => { assert.deepEqual([cmd, ...args], ['osmium', 'fileinfo', '-j', 'x.pbf']); return { status: 0, stdout: JSON.stringify({ header: { boxes: ['(0,0,1,1)'] } }) }; };
  assert.deepEqual(readPbfBoxes('x.pbf', ok), [[0, 0, 1, 1]]);
  assert.throws(() => readPbfBoxes('x.pbf', () => ({ status: 0, stdout: JSON.stringify({ header: { boxes: [] } }) })), /no bounding box/);
  assert.throws(() => readPbfBoxes('x.pbf', () => ({ status: 2, stderr: 'bad file' })), /exit code 2.*bad file/);
  assert.throws(() => readPbfBoxes('x.pbf', () => ({ error: { code: 'ENOENT' } })), /osmium was not found/);
  assert.throws(() => readPbfBoxes('x.pbf', () => ({ status: 0, stdout: 'nope' })), /no valid JSON/);
});

test('citiesInBoxes: the city circle plus the margin must meet a box; border cities are in both parts', () => {
  const west = [[-10, 0, 0, 10]]; const east = [[0, 0, 10, 10]];
  const cities = [
    { id: 'in-west', lon: -5, lat: 5, radiusM: 2500 },
    { id: 'in-east', lon: 5, lat: 5, radiusM: 2500 },
    { id: 'border', lon: 0.01, lat: 5, radiusM: 2500 }, // centre in the east box, its circle reaches ~0.03 degrees west
    { id: 'just-out', lon: -0.05, lat: 5, radiusM: 2500 }, // ~5.5 km west of the line: out of the east box
    { id: 'far', lon: 50, lat: 50, radiusM: 2500 },
  ];
  const ids = (r) => r.map((c) => c.id);
  assert.deepEqual(ids(citiesInBoxes(cities, west, 15)), ['in-west', 'border', 'just-out']);
  assert.deepEqual(ids(citiesInBoxes(cities, east, 15)), ['in-east', 'border']);
  // a city whose centre is outside the box but whose circle + margin reaches it
  const c = { id: 'edge', lon: -0.0225, lat: 5, radiusM: 2500 }; // 2.5 km = 0.0225 degrees of longitude at 5 N (approx.)
  assert.equal(citiesInBoxes([c], east, 0).length, 1);
  assert.equal(citiesInBoxes([{ ...c, lon: -0.03 }], east, 0).length, 0);
  assert.equal(citiesInBoxes([{ ...c, lon: -0.03 }], east, 1000).length, 1, 'the exclusion buffer widens the reach');
  assert.deepEqual(ids(citiesInBoxes(cities, [...west, ...east], 15)), ['in-west', 'in-east', 'border', 'just-out']);
});

// ---- sharding ----
test('selectShard: disjoint, complete, deterministic, independent of the input order', () => {
  const cities = Array.from({ length: 23 }, (_, i) => ({ id: `c${String(i * 7 % 23).padStart(2, '0')}`, lon: 0, lat: 0, radiusM: 1 }));
  const shards = [1, 2, 3, 4].map((k) => selectShard(cities, k, 4).map((c) => c.id));
  assert.deepEqual(shards.flat().sort(), cities.map((c) => c.id).sort());
  assert.equal(new Set(shards.flat()).size, 23);
  assert.deepEqual(shards.map((s) => s.length), [6, 6, 6, 5]);
  assert.deepEqual(selectShard([...cities].reverse(), 2, 4).map((c) => c.id), shards[1]);
  assert.deepEqual(selectShard(cities, 1, 1).map((c) => c.id), cities.map((c) => c.id).sort());
});

test('parseShard / shardCount / shardedPartName', () => {
  assert.deepEqual(parseShard('2/3'), { k: 2, n: 3 });
  for (const bad of ['0/3', '4/3', '1', '1/0', 'a/b', '1/2/3', '']) assert.throws(() => parseShard(bad), /--shard/, bad);
  assert.equal(shardCount(0, 600), 1);
  assert.equal(shardCount(600, 600), 1);
  assert.equal(shardCount(601, 600), 2);
  assert.equal(shardCount(3743, 1000), 4);
  assert.throws(() => shardCount(10, 0), /maxCitiesPerJob/);
  assert.equal(shardedPartName('europe__germany', null), 'europe__germany');
  assert.equal(shardedPartName('europe__germany', { k: 2, n: 3 }), 'europe__germany--s2of3');
});

// ---- the matrix ----
const REGIONS_JSON = { groups: { americas: { children: ['north-america'], split: ['north-america/us'] }, rest: { children: ['asia'], split: [] } } };
const entry = (region, country) => ({ line: `${region}\thttps://download.geofabrik.de/${region}-latest.osm.pbf`, country });
const partName = (r) => r.replaceAll('/', '__');

test('splitParents / isSplitRegion', () => {
  assert.deepEqual(splitParents(REGIONS_JSON), ['north-america/us']);
  assert.equal(isSplitRegion('north-america/us/california', ['north-america/us']), true);
  assert.equal(isSplitRegion('north-america/us', ['north-america/us']), false);
  assert.equal(isSplitRegion('north-america/us-midwest', ['north-america/us']), false);
});

test('buildMatrix: only a large single-region country is sharded; the rest is exactly as before', () => {
  const counts = { DE: 963, HU: 100, IN: 3743, US: 3126 };
  const opts = { cityCount: (cc) => counts[cc], maxPerJob: 1000, splitParentList: splitParents(REGIONS_JSON), partName };
  const keep = [entry('europe/germany', 'DE'), entry('europe/hungary', 'HU'), entry('asia/india', 'IN'), entry('north-america/us/california', 'US'), entry('north-america/us/texas', 'US')];
  const m = buildMatrix(keep, opts).include;
  assert.deepEqual(m.slice(0, 2).map((x) => Object.keys(x)), [['region', 'url', 'part'], ['region', 'url', 'part']], 'no shard keys without sharding');
  assert.equal(m[0].part, 'europe__germany');
  const india = m.filter((x) => x.region === 'asia/india');
  assert.deepEqual(india.map((x) => [x.shard, x.shards, x.part]), [1, 2, 3, 4].map((k) => [k, 4, `asia__india--s${k}of4`]));
  assert.equal(india[0].url, 'https://download.geofabrik.de/asia/india-latest.osm.pbf');
  assert.deepEqual(m.filter((x) => x.region.startsWith('north-america/us/')).map((x) => x.part), ['north-america__us__california', 'north-america__us__texas'], 'split regions are not sharded');
  assert.equal(m.length, 2 + 4 + 2);
  assert.equal(new Set(m.map((x) => x.part)).size, m.length, 'part names are unique');
  // threshold 600 shards Germany too; a country with two regions in the run is not sharded
  assert.equal(buildMatrix([entry('europe/germany', 'DE')], { ...opts, maxPerJob: 600 }).include.length, 2);
  assert.equal(buildMatrix([entry('x/a', 'DE'), entry('x/b', 'DE')], { ...opts, maxPerJob: 600 }).include.length, 2);
  assert.equal(buildMatrix([entry('x/a', 'DE'), entry('x/b', 'DE')], { ...opts, maxPerJob: 600 }).include[0].shard, undefined);
});

// ---- merging ----
test('mergeParts: union over parts, one circle per ref (larger radius), ref-less by centre + radius, ranked; the limit is applied separately', () => {
  const a = { berlin: [circle('way/1', 50, 9000), circle('way/2', 40, 8000)] };
  const b = { berlin: [circle('way/1', 60, 9500), circle('way/3', 30, 7000), circle(undefined, 20, 6000, [1, 1]), circle(undefined, 20, 6000, [1, 1])] };
  const m = mergeParts([a, b]).berlin;
  assert.deepEqual(m.map((c) => [c.ref ?? 'none', c.radiusM]), [['way/1', 60], ['way/2', 40], ['way/3', 30], ['none', 20]]);
  const capped = capPerCity(mergeParts([a, b]), 2);
  assert.deepEqual(capped.byCity.berlin.map((c) => c.ref), ['way/1', 'way/2']);
  assert.equal(capped.dropped, 2);
  assert.notEqual(circleKey(circle(undefined, 20, 1, [1, 1])), circleKey(circle(undefined, 20, 1, [1, 2])));
  assert.deepEqual(mergeParts([a, { berlin: [] }, { other: [circle('way/9', 5, 5)] }]).berlin.map((c) => c.ref), ['way/1', 'way/2'], 'an empty part removes nothing');
  assert.deepEqual(Object.keys(mergeParts([a, { other: [] }])), ['berlin', 'other']);
});

test('mergeParts: the dedupe keeps a shared park with the nearest city, also without a ref', () => {
  const byCity = { a: [circle('way/1', 10, 100, [0, 0.1]), circle(undefined, 5, 50, [0, 0.2])], b: [circle('way/1', 10, 100, [0, 0.1]), circle(undefined, 5, 50, [0, 0.2])] };
  const centers = new Map([['a', [0, 0]], ['b', [0, 1]]]);
  const { byCity: out, dropped } = dedupeSharedParks(byCity, centers);
  assert.deepEqual(out.a.map((c) => c.ref ?? 'none'), ['way/1', 'none']);
  assert.deepEqual(out.b, []);
  assert.equal(dropped, 2);
});

test('partsForMerge: a city that timed out in one part keeps the good result of another part', () => {
  const parts = [
    { region: 'r/one', country: 'US', cities: { x: { circles: [], stats: { timeout: 1 } }, y: { circles: [circle('way/1', 9, 90)], stats: {} } } },
    { region: 'r/two', country: 'US', cities: { x: { circles: [circle('way/2', 8, 80)], stats: {} }, z: { circles: [], stats: { timeout: 1 } } } },
  ];
  const u = partsForMerge(parts);
  assert.deepEqual([...u.timedOut], [['x', ['r/one']], ['z', ['r/two']]]);
  const m = mergeParts(u.circles);
  assert.deepEqual(m.x.map((c) => c.ref), ['way/2']);
  assert.deepEqual(m.y.map((c) => c.ref), ['way/1']);
  assert.equal(m.z, undefined, 'a city that timed out everywhere has no entry (the merge lists it as empty)');
});

test('buildCountry: a split city from two parts, a timeout in one part', async (t) => {
  let buildCountry;
  try { ({ buildCountry } = await import('../parks/scripts/build-parks.mjs')); } catch (e) { t.skip(`build-parks.mjs needs the pg package (npm ci --prefix parks): ${e.message}`); return; }
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-merge-'));
  const cities = [{ id: 'x', lon: 0, lat: 0, radiusM: 2500 }, { id: 'y', lon: 0.5, lat: 0, radiusM: 2500 }];
  const params = { minAreaM2: 1, exclusionBufferM: 15, maxPerCity: 2, minRadiusM: 1 };
  const part = (region, cs) => ({ region, country: 'US', cities: cs });
  const parts = [
    part('r/one', { x: { circles: [circle('way/1', 50, 9000, [0, 0]), circle('way/2', 40, 8000, [0, 0.001])], stats: {} }, y: { circles: [], stats: { timeout: 1 } } }),
    part('r/two', { x: { circles: [circle('way/1', 55, 9000, [0, 0]), circle('way/3', 45, 8500, [0, 0.002])], stats: {} }, y: { circles: [circle('way/9', 30, 5000, [0.5, 0])], stats: {} } }),
  ];
  const warn = console.warn; const warned = []; console.warn = (m) => warned.push(m);
  let r;
  try { r = buildCountry({ country: 'US', parts, cities, params, dataDir: path.join(dir, 'data'), outDir: path.join(dir, 'out'), allowShrink: true }); } finally { console.warn = warn; }
  assert.deepEqual(r.file.cities.x.map((c) => [c.ref, c.radiusM]), [['way/1', 55], ['way/3', 45]], 'union, one per ref, ranked by area then ref, at most maxPerCity');
  assert.deepEqual(r.file.cities.y.map((c) => c.ref), ['way/9'], 'the timeout in one part does not wipe the other part');
  assert.ok(warned.some((m) => /city y hit the statement timeout in r\/one/.test(m)));
  assert.ok(existsSync(path.join(dir, 'data', 'US.json')));
});

// ---- plan (filter-regions) ----
function writeIndex(dir, regions) {
  const feat = (p, cc) => ({ properties: { urls: { pbf: `https://download.geofabrik.de/${p}-latest.osm.pbf` }, ...(cc ? { 'iso3166-1:alpha2': cc } : {}) } });
  writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ features: regions.map(([p, cc]) => feat(p, cc)) }));
  writeFileSync(path.join(dir, 'regions.tsv'), `${regions.map(([p]) => `${p}\thttps://download.geofabrik.de/${p}-latest.osm.pbf`).join('\n')}\n`);
}
const cityList = (n, prefix = 'c') => JSON.stringify(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, 19, 47, 2500]));

test('parks filter-regions: matrix with shards; hu-gb style runs and --only stay unsharded', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-plan-'));
  mkdirSync(path.join(dir, 'cities'));
  writeFileSync(path.join(dir, 'cities', 'HU.json'), cityList(50, 'h'));
  writeFileSync(path.join(dir, 'cities', 'IN.json'), cityList(2300, 'i'));
  writeFileSync(path.join(dir, 'cities', 'US.json'), cityList(1500, 'u'));
  writeIndex(dir, [['europe/hungary', ['HU']], ['asia/india', ['IN']], ['north-america/us', ['US']], ['north-america/us/california'], ['north-america/us/texas']]);
  const run = (...extra) => spawnSync('node', [path.join(ROOT, 'parks/scripts/filter-regions.mjs'), '--index', path.join(dir, 'index.json'), '--regions-file', path.join(dir, 'regions.tsv'),
    '--cities-dir', path.join(dir, 'cities'), '--format', 'matrix', ...extra], { encoding: 'utf-8' });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const inc = JSON.parse(r.stdout).include;
  const hu = inc.find((x) => x.region === 'europe/hungary');
  assert.deepEqual(Object.keys(hu), ['region', 'url', 'part']);
  assert.deepEqual(inc.filter((x) => x.region === 'asia/india').map((x) => `${x.shard}/${x.shards}`), ['1/3', '2/3', '3/3']);
  // the whole-US region (not split by regions.json parents in this index) is one country with three regions in the run: not sharded
  assert.ok(inc.filter((x) => x.region.startsWith('north-america/us')).every((x) => x.shard === undefined));
  const only = JSON.parse(run('--only', 'i5').stdout).include;
  assert.deepEqual(only.map((x) => x.part), ['asia__india']);
});

test('parks filter-regions: more than 256 jobs is an error', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-plan-'));
  mkdirSync(path.join(dir, 'cities'));
  writeFileSync(path.join(dir, 'cities', 'IN.json'), cityList(256 * 1000 + 1, 'i'));
  writeIndex(dir, [['asia/india', ['IN']]]);
  const r = spawnSync('node', [path.join(ROOT, 'parks/scripts/filter-regions.mjs'), '--index', path.join(dir, 'index.json'), '--regions-file', path.join(dir, 'regions.tsv'),
    '--cities-dir', path.join(dir, 'cities'), '--format', 'matrix'], { encoding: 'utf-8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /exceed the GitHub matrix limit of 256/);
});

test('parks-config.json and regions.json are consistent with the plan', () => {
  const cfg = JSON.parse(readFileSync(path.join(ROOT, 'parks/scripts/parks-config.json'), 'utf-8'));
  assert.ok(Number.isInteger(cfg.maxCitiesPerJob) && cfg.maxCitiesPerJob >= 1);
  assert.deepEqual(splitParents(JSON.parse(readFileSync(path.join(ROOT, 'scripts/regions.json'), 'utf-8'))), ['north-america/us']);
});

// ---- per-country city limit ----
const realConfig = () => JSON.parse(readFileSync(path.join(ROOT, 'parks/scripts/parks-config.json'), 'utf-8'));
const realCities = (cc) => parseCityList(JSON.parse(readFileSync(path.join(ROOT, 'parks/cities', `${cc}.json`), 'utf-8')));
const countries = () => readdirSync(path.join(ROOT, 'parks/cities')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
const realMatrix = (keep, cfg) => buildMatrix(keep, { cityCount: (cc) => realCities(cc).length, maxPerJob: cfg.maxCitiesPerJob, maxPerJobByCountry: cfg.maxCitiesPerJobByCountry, partName }).include;

test('maxCitiesFor: the own override, else the global value; positive whole numbers only', () => {
  const cfg = { maxCitiesPerJob: 1000, maxCitiesPerJobByCountry: { CA: 60 } };
  assert.equal(maxCitiesFor(cfg, 'CA'), 60);
  assert.equal(maxCitiesFor(cfg, 'DE'), 1000);
  assert.equal(maxCitiesFor({ maxCitiesPerJob: 1000 }, 'CA'), 1000);
  assert.equal(maxCitiesFor(cfg, 'constructor'), 1000, 'inherited properties are not overrides');
  assert.equal(maxCitiesFor({ maxCitiesPerJob: 1000, maxCitiesPerJobByCountry: Object.create({ CA: 1 }) }, 'CA'), 1000);
  for (const bad of [0, -1, 1.5, '60', null, undefined, NaN]) {
    assert.throws(() => maxCitiesFor({ maxCitiesPerJob: 1000, maxCitiesPerJobByCountry: { CA: bad } }, 'CA'), /maxCitiesPerJobByCountry\.CA/, String(bad));
    assert.throws(() => maxCitiesFor({ maxCitiesPerJob: bad }, 'DE'), /maxCitiesPerJob/, String(bad));
  }
});

test('the real config splits CA into 5 disjoint and complete shards', () => {
  const m = realMatrix([entry('north-america/canada', 'CA')], realConfig());
  assert.deepEqual(m.map((x) => [x.shard, x.shards, x.part]), [1, 2, 3, 4, 5].map((k) => [k, 5, `north-america__canada--s${k}of5`]));
  const cities = realCities('CA');
  assert.equal(cities.length, 297);
  const ids = m.flatMap((x) => selectShard(cities, x.shard, x.shards).map((c) => c.id));
  assert.equal(ids.length, 297);
  assert.deepEqual([...new Set(ids)].sort(), cities.map((c) => c.id).sort());
});

test('every other country has the same shard count as with the global limit alone', () => {
  const cfg = realConfig();
  const others = countries().filter((cc) => cc !== 'CA');
  assert.ok(others.length > 200);
  for (const cc of others) assert.equal(maxCitiesFor(cfg, cc), cfg.maxCitiesPerJob, cc);
  for (const cc of others) {
    const n = shardCount(realCities(cc).length, cfg.maxCitiesPerJob);
    assert.equal(realMatrix([entry(`x/${cc.toLowerCase()}`, cc)], cfg).length, n, cc);
  }
});

test('buildCountry: the 5 CA shard parts give one complete CA file', async (t) => {
  let buildCountry;
  try { ({ buildCountry } = await import('../parks/scripts/build-parks.mjs')); } catch (e) { t.skip(`build-parks.mjs needs the pg package (npm ci --prefix parks): ${e.message}`); return; }
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-merge-ca-'));
  const cities = realCities('CA');
  const parts = [1, 2, 3, 4, 5].map((k) => ({
    region: 'north-america/canada', country: 'CA', shard: `${k}/5`,
    cities: Object.fromEntries(selectShard(cities, k, 5).map((c) => [c.id, { circles: [circle(`way/${c.id}`, 30, 5000, [c.lon, c.lat])], stats: {} }])),
  }));
  const r = buildCountry({ country: 'CA', parts, cities, params: { maxPerCity: 5 }, dataDir: path.join(dir, 'data'), outDir: path.join(dir, 'out'), allowShrink: false });
  assert.deepEqual(Object.keys(r.file.cities), cities.map((c) => c.id).sort());
  assert.ok(Object.entries(r.file.cities).every(([id, l]) => l.length === 1 && l[0].ref === `way/${id}`));
  assert.equal(r.stats.circles, 297);
});
