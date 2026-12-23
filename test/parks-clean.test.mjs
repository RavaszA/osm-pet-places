// node --test test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanParks, parseParkExcludeList, readParkExcludeFile, renderCountryFile, unknownExcludeRefs } from '../parks/scripts/parks-lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const circle = (ref, radiusM, name = null, center = [19, 47]) => ({ name, center, radiusM, source: 'osm', ref });
const refs = (list) => list.map((c) => c.ref);
const keptOf = (...list) => refs(cleanParks({ a: list }).byCity.a);

test('same centre: named beats unnamed, even with a smaller radius', () => {
  assert.deepEqual(keptOf(circle('way/1', 90), circle('way/2', 40, 'Park')), ['way/2']);
});

test('same centre: the larger radius wins among named and among unnamed circles', () => {
  assert.deepEqual(keptOf(circle('way/1', 40), circle('way/2', 90)), ['way/2']);
  assert.deepEqual(keptOf(circle('way/1', 40, 'A'), circle('way/2', 90, 'B')), ['way/2']);
});

test('same centre, full tie: the smaller OSM number (numeric), then the type, in any input order', () => {
  for (const [a, b, win] of [['way/10', 'way/9', 'way/9'], ['relation/20', 'way/3', 'way/3'], ['way/5', 'relation/5', 'relation/5']]) {
    assert.deepEqual(keptOf(circle(a, 50), circle(b, 50)), [win]);
    assert.deepEqual(keptOf(circle(b, 50), circle(a, 50)), [win]);
  }
});

test('the kept circles stay in order; another centre and another city are not affected', () => {
  const r = cleanParks({
    a: [circle('way/3', 30, null, [1, 1]), circle('way/1', 50), circle('way/2', 60), circle('way/4', 20, null, [19, 47.000001])],
    b: [circle('way/1', 50)],
    c: [],
  });
  assert.deepEqual(refs(r.byCity.a), ['way/3', 'way/2', 'way/4']);
  assert.deepEqual(refs(r.byCity.b), ['way/1']);
  assert.deepEqual(r.byCity.c, []);
  assert.deepEqual([r.excluded, r.sameCenter], [0, 1]);
});

test('an excluded ref does not appear and does not beat another circle of its centre', () => {
  const r = cleanParks({ a: [circle('way/1', 90, 'Big'), circle('way/2', 40)], b: [circle('way/1', 90, 'Big'), circle('relation/7', 30, null, [2, 2])] }, new Set(['way/1', 'relation/7']));
  assert.deepEqual(refs(r.byCity.a), ['way/2']);
  assert.deepEqual(r.byCity.b, []);
  assert.deepEqual([r.excluded, r.sameCenter, [...r.removedRefs].sort()], [3, 0, ['relation/7', 'way/1']]);
});

test('exclusion list: entries with ref and reason; malformed entries are clear errors', () => {
  assert.deepEqual([...parseParkExcludeList({ _comment: 'x', excludeRefs: [{ ref: 'way/12', reason: 'private' }, { ref: 'relation/3', reason: 'a car park' }] })], ['way/12', 'relation/3']);
  for (const bad of [null, {}, { excludeRefs: 'way/1' }]) assert.throws(() => parseParkExcludeList(bad), /excludeRefs must be a list/);
  for (const e of ['way/1', null, {}, { ref: 'w12', reason: 'x' }, { ref: 'node/1', reason: 'x' }]) assert.throws(() => parseParkExcludeList({ excludeRefs: [e] }), /entry 1 .*"ref" must look like/, JSON.stringify(e));
  for (const e of [{ ref: 'way/1' }, { ref: 'way/1', reason: ' ' }]) assert.throws(() => parseParkExcludeList({ excludeRefs: [e] }), /way\/1.*"reason"/);
});

test('the shipped exclusion list is valid and empty', () => {
  assert.equal(readParkExcludeFile(path.join(ROOT, 'scripts', 'parks-exclude.json')).size, 0);
});

// ---- the script on existing data files ----
function sample(excludeRefs = []) {
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-clean-'));
  for (const d of ['data', 'out', 'cities']) mkdirSync(path.join(dir, d));
  const source = 'test';
  const write = (cc, cities) => writeFileSync(path.join(dir, 'data', `${cc}.json`), renderCountryFile({ version: 3, country: cc, source, cities }));
  write('HU', { x: [circle('way/1', 50), circle('way/2', 80, 'Liget'), circle('way/3', 35, null, [19.1, 47])], y: [circle('way/1', 50)] });
  write('AT', { z: [circle('way/9', 40, null, [16, 48])] });
  writeFileSync(path.join(dir, 'cities', 'HU.json'), JSON.stringify([['x', 19, 47, 2500], ['y', 19.2, 47, 2500]]));
  writeFileSync(path.join(dir, 'cities', 'AT.json'), JSON.stringify([['z', 16, 48, 2500]]));
  writeFileSync(path.join(dir, 'out', 'AT.html'), 'old page');
  writeFileSync(path.join(dir, 'exclude.json'), JSON.stringify({ excludeRefs }));
  return dir;
}
const read = (dir, f) => readFileSync(path.join(dir, f), 'utf-8');
const runClean = (dir) => spawnSync('node', [path.join(ROOT, 'parks/scripts/clean-parks.mjs'), '--data-dir', path.join(dir, 'data'), '--out-dir', path.join(dir, 'out'),
  '--cities-dir', path.join(dir, 'cities'), '--exclude-file', path.join(dir, 'exclude.json')], { encoding: 'utf-8' });

test('clean-parks: rewrites only changed countries and raises their version, warns on an unknown ref; a second run changes nothing', () => {
  const dir = sample([{ ref: 'way/3', reason: 'fenced off' }, { ref: 'way/777', reason: 'typo' }]);
  const at = read(dir, 'data/AT.json');
  const first = runClean(dir);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /HU: 4 -> 2 circles \(excluded 1, same centre 1\)/);
  assert.match(first.stdout, /AT: 1 -> 1 circles \(unchanged\)/);
  assert.match(first.stdout, /Total: 5 -> 3 circles in 2 countries, 1 changed/);
  assert.match(first.stderr, /way\/777 was not found/);
  assert.doesNotMatch(first.stderr, /way\/3 /);
  const hu = JSON.parse(read(dir, 'data/HU.json'));
  assert.equal(hu.version, 4);
  assert.equal(hu.source, 'test');
  assert.deepEqual([refs(hu.cities.x), refs(hu.cities.y)], [['way/2'], ['way/1']]);
  assert.equal(read(dir, 'data/AT.json'), at);
  assert.equal(read(dir, 'out/AT.html'), 'old page');
  const html = read(dir, 'out/HU.html');
  assert.match(html, /The smallest circles\. Click/);
  assert.doesNotMatch(html, /Free \(m\)|closest to an excluded feature|clearanceM === null/);
  assert.match(html, /2 cities, 2 circles/);
  const data = read(dir, 'data/HU.json');
  const second = runClean(dir);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Total: 3 -> 3 circles in 2 countries, 0 changed/);
  assert.equal(read(dir, 'data/HU.json'), data);
  assert.equal(read(dir, 'out/HU.html'), html);
});

test('clean-parks: a malformed exclusion list is an error and no file is touched', () => {
  const dir = sample([{ ref: 'way/3' }]);
  const before = read(dir, 'data/HU.json');
  const r = runClean(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /"reason"/);
  assert.equal(read(dir, 'data/HU.json'), before);
});

test('unknownExcludeRefs: a ref in a data file or just removed is known', () => {
  const dir = sample();
  assert.deepEqual(unknownExcludeRefs(new Set(['way/1', 'way/55', 'way/66']), path.join(dir, 'data'), new Set(['way/55'])), ['way/66']);
});

// ---- the merge step ----
test('buildCountry: the full merge and the patch both clean the circles', async (t) => {
  let buildCountry;
  try { ({ buildCountry } = await import('../parks/scripts/build-parks.mjs')); } catch (e) { t.skip(`build-parks.mjs needs the pg package (npm ci --prefix parks): ${e.message}`); return; }
  const dir = mkdtempSync(path.join(tmpdir(), 'parks-merge-clean-'));
  const cities = [{ id: 'x', lon: 19, lat: 47, radiusM: 2500 }, { id: 'y', lon: 19.5, lat: 47, radiusM: 2500 }];
  const raw = (ref, radiusM, name, center) => ({ ...circle(ref, radiusM, name, center), areaM2: radiusM * 100, clearanceM: 5 });
  const run = (cs, extra = {}) => buildCountry({ country: 'HU', parts: [{ region: 'r/one', country: 'HU', cities: cs }], cities, params: { maxPerCity: 10 },
    dataDir: path.join(dir, 'data'), outDir: path.join(dir, 'out'), allowShrink: true, ...extra });
  const full = run({
    x: { circles: [raw('way/1', 50, null, [19, 47]), raw('way/2', 80, 'Liget', [19, 47]), raw('way/3', 35, null, [19.1, 47])], stats: {} },
    y: { circles: [raw('way/4', 45, null, [19.5, 47])], stats: {} },
  }, { excludeRefs: new Set(['way/3']) });
  assert.deepEqual([refs(full.file.cities.x), refs(full.file.cities.y)], [['way/2'], ['way/4']]);
  assert.deepEqual([full.stats.excluded, full.stats.sameCenter, full.stats.circles], [1, 1, 2]);
  assert.ok(full.spot.every((s) => ['way/2', 'way/4'].includes(s.ref)));
  const patch = run({ y: { circles: [raw('way/5', 40, null, [19.5, 47]), raw('way/6', 60, null, [19.5, 47]), raw('way/7', 30, null, [19.6, 47])], stats: {} } },
    { patch: true, excludeRefs: new Set(['way/7']) });
  assert.deepEqual([refs(patch.file.cities.x), refs(patch.file.cities.y)], [['way/2'], ['way/6']]);
  assert.deepEqual(patch.spot.map((s) => s.ref), ['way/6']);
});
