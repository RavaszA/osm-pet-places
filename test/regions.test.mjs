// node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRegionIndex, selectRegions, groupPartsByCountry, parseAssignments, resolveRegionGroup } from '../scripts/pet-places-lib.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const feat = (p, cc) => ({ properties: { urls: { pbf: `https://download.geofabrik.de/${p}-latest.osm.pbf` }, ...(cc ? { 'iso3166-1:alpha2': cc } : {}) } });
const INDEX = { features: [
  feat('europe'), feat('europe/hungary', ['HU']), feat('europe/austria', ['AT']), feat('europe/united-kingdom', ['GB']),
  feat('europe/great-britain', ['GB']), feat('europe/alps'), feat('europe/dach', ['DE', 'AT', 'CH']),
  feat('europe/ireland-and-northern-ireland', ['IE', 'GB']), feat('europe/guernsey-jersey', ['GG', 'JE']),
  feat('europe/britain-and-ireland', ['GB', 'IE']),
] };
const ASSIGN = parseAssignments({ 'europe/ireland-and-northern-ireland': { country: 'IE', minus: 'GB' } });
const map = parseRegionIndex(INDEX);
const SPEC = { children: ['europe'], skip: ['europe/great-britain'] };

test('selectRegions drops 0 / >=2 country regions and keeps assigned ones', () => {
  const { regions, skipped } = selectRegions(map, SPEC, ASSIGN);
  assert.deepEqual(regions, ['europe/austria', 'europe/hungary', 'europe/ireland-and-northern-ireland', 'europe/united-kingdom']);
  assert.deepEqual(skipped.map((s) => s.region), ['europe/alps', 'europe/britain-and-ireland', 'europe/dach', 'europe/guernsey-jersey']);
  assert.equal(skipped.find((s) => s.region === 'europe/alps').reason, 'has no country code');
  assert.ok(resolveRegionGroup(map, SPEC).includes('europe/alps'), 'resolveRegionGroup is unchanged');
});

test('selectRegions fails when the minus country is not selected', () => {
  assert.throws(() => selectRegions(map, { regions: ['europe/ireland-and-northern-ireland'] }, ASSIGN), /no GB region/);
});

test('groupPartsByCountry: assign puts the region under its country, minus must be present', () => {
  const r = groupPartsByCountry(map, ['europe/united-kingdom', 'europe/ireland-and-northern-ireland', 'europe/dach'], ASSIGN);
  assert.deepEqual([...r.byCountry], [['GB', ['europe/united-kingdom']], ['IE', ['europe/ireland-and-northern-ireland']]]);
  assert.equal(r.minus.get('europe/ireland-and-northern-ireland'), 'GB');
  assert.equal(r.skipped[0].region, 'europe/dach');
  assert.throws(() => groupPartsByCountry(map, ['europe/ireland-and-northern-ireland', 'europe/hungary'], ASSIGN), /no GB part/);
  // without assign the behaviour is the old one (skipped, no error)
  assert.deepEqual(groupPartsByCountry(map, ['europe/ireland-and-northern-ireland']).skipped.length, 1);
});

test('parseAssignments rejects bad entries', () => {
  assert.throws(() => parseAssignments({ 'europe/x': { country: 'IE', minus: 'IE' } }));
  assert.throws(() => parseAssignments({ 'europe/x': { country: 'ie', minus: 'GB' } }));
});

// ---- end to end through the merge CLI with synthetic parts ----
const line = (id, lon, lat, tags) => JSON.stringify({ type: 'Feature', id, properties: tags, geometry: { type: 'Point', coordinates: [lon, lat] } });
const seq = (...l) => `${l.join('\n')}\n`;
function setup(parts, existing = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pp-test-'));
  mkdirSync(path.join(dir, 'parts')); mkdirSync(path.join(dir, 'data'));
  writeFileSync(path.join(dir, 'index.json'), JSON.stringify(INDEX));
  for (const [n, t] of Object.entries(parts)) writeFileSync(path.join(dir, 'parts', `${n}.geojsonseq`), t);
  for (const [cc, t] of Object.entries(existing)) writeFileSync(path.join(dir, 'data', `${cc}.json`), t);
  return dir;
}
const merge = (dir) => spawnSync('node', [path.join(ROOT, 'scripts/build-pet-places.mjs'), '--index', path.join(dir, 'index.json'), '--parts-dir', path.join(dir, 'parts'),
  '--extract-date', '2026-12-20', '--data-dir', path.join(dir, 'data'), '--out-dir', path.join(dir, 'out')], { encoding: 'utf-8' });
const places = (dir, cc) => JSON.parse(readFileSync(path.join(dir, 'data', `${cc}.json`), 'utf-8')).places.map((p) => p[0]);
const water = (id, lon = 19, lat = 47) => line(id, lon, lat, { amenity: 'drinking_water' });

test('merge: IE gets the island minus the places already in GB; others untouched', () => {
  const old = '{"version":3,"country":"HU","source":"OpenStreetMap (ODbL)","extractDate":"2026-01-01","places":[["n9","water",null,19,47]]}\n';
  const dir = setup({
    europe__austria: seq(water('n1')),
    'europe__united-kingdom': seq(water('n100'), water('n101')),
    'europe__ireland-and-northern-ireland': seq(water('n100'), water('n200'), water('n201')),
  }, { HU: old });
  const r = merge(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(places(dir, 'IE'), ['n200', 'n201']);
  assert.deepEqual(places(dir, 'GB'), ['n100', 'n101']);
  assert.deepEqual(places(dir, 'AT'), ['n1']);
  assert.equal(readFileSync(path.join(dir, 'data', 'HU.json'), 'utf-8'), old, 'a country not in the run is not touched');
  assert.ok(!existsSync(path.join(dir, 'data', 'DE.json')));
});

test('merge: stops with an error when the minus country has no part', () => {
  const dir = setup({ 'europe__ireland-and-northern-ireland': seq(water('n200')), europe__austria: seq(water('n1')) });
  const r = merge(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no GB part/);
  assert.ok(!existsSync(path.join(dir, 'data', 'IE.json')) && !existsSync(path.join(dir, 'data', 'AT.json')));
});

test('list-regions: matrix output, skipped regions go to stderr', () => {
  const dir = setup({});
  const r = spawnSync('node', [path.join(ROOT, 'scripts/list-regions.mjs'), '--index', path.join(dir, 'index.json'), '--regions',
    'europe/hungary,europe/dach,europe/united-kingdom,europe/ireland-and-northern-ireland', '--one-country', 'yes', '--format', 'matrix'], { encoding: 'utf-8' });
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(r.stdout);
  assert.deepEqual(m.include.map((x) => x.part), ['europe__hungary', 'europe__united-kingdom', 'europe__ireland-and-northern-ireland']);
  assert.match(r.stderr, /Skipped: europe\/dach/);
});

// ---- an assigned region without `minus` (a region with no country code of its own) ----
const INDEX2 = { features: [...INDEX.features, feat('europe/kosovo'), feat('europe/isle-of-man')] };
const ASSIGN2 = parseAssignments({ 'europe/ireland-and-northern-ireland': { country: 'IE', minus: 'GB' }, 'europe/kosovo': { country: 'XK' } });
const map2 = parseRegionIndex(INDEX2);

test('parseAssignments: minus is optional, but must be valid when given', () => {
  assert.deepEqual(parseAssignments({ 'europe/kosovo': { country: 'XK' } }).get('europe/kosovo'), { country: 'XK', minus: null });
  assert.throws(() => parseAssignments({ 'europe/kosovo': { country: 'XK', minus: 'xk' } }));
  assert.throws(() => parseAssignments({ 'europe/kosovo': { country: 'XK', minus: 'XK' } }));
  const cfg = JSON.parse(readFileSync(path.join(ROOT, 'scripts/regions.json'), 'utf-8'));
  const real = parseAssignments(cfg.assign);
  assert.equal(real.get('europe/kosovo').country, 'XK');
  assert.equal(real.get('europe/isle-of-man').country, 'IM');
});

test('selectRegions / groupPartsByCountry: an assigned region without minus needs no other country', () => {
  const sel = selectRegions(map2, { regions: ['europe/kosovo', 'europe/isle-of-man'] }, ASSIGN2);
  assert.deepEqual(sel.regions, ['europe/kosovo']);
  assert.deepEqual(sel.skipped.map((s) => s.region), ['europe/isle-of-man']);
  const r = groupPartsByCountry(map2, ['europe/kosovo', 'europe/austria'], ASSIGN2);
  assert.deepEqual([...r.byCountry], [['AT', ['europe/austria']], ['XK', ['europe/kosovo']]]);
  assert.equal(r.minus.size, 0);
});

test('merge: XK from an assigned region without minus; nothing is subtracted', () => {
  const dir = setup({ europe__kosovo: seq(water('n300'), water('n301')), europe__austria: seq(water('n1')) });
  writeFileSync(path.join(dir, 'index.json'), JSON.stringify(INDEX2));
  const r = merge(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(places(dir, 'XK'), ['n300', 'n301']);
  assert.deepEqual(places(dir, 'AT'), ['n1']);
});

// ---- parks: filter-regions ----
test('parks filter-regions: assign, city lists, --only and the matrix format', () => {
  const dir = setup({});
  writeFileSync(path.join(dir, 'index.json'), JSON.stringify(INDEX2));
  mkdirSync(path.join(dir, 'cities'));
  const list = (ids) => JSON.stringify(ids.map((id) => [id, 19, 47, 1000]));
  writeFileSync(path.join(dir, 'cities', 'HU.json'), list(['budapest', 'szeged']));
  writeFileSync(path.join(dir, 'cities', 'GB.json'), list(['london']));
  writeFileSync(path.join(dir, 'cities', 'IE.json'), list(['dublin']));
  writeFileSync(path.join(dir, 'cities', 'XK.json'), list(['pristina']));
  const tsv = ['europe/hungary', 'europe/austria', 'europe/united-kingdom', 'europe/ireland-and-northern-ireland', 'europe/kosovo', 'europe/dach', 'europe/isle-of-man']
    .map((p) => `${p}\thttps://download.geofabrik.de/${p}-latest.osm.pbf`).join('\n');
  writeFileSync(path.join(dir, 'regions.tsv'), `${tsv}\n`);
  const run = (...extra) => spawnSync('node', [path.join(ROOT, 'parks/scripts/filter-regions.mjs'), '--index', path.join(dir, 'index.json'), '--regions-file', path.join(dir, 'regions.tsv'),
    '--cities-dir', path.join(dir, 'cities'), ...extra], { encoding: 'utf-8' });
  const all = run('--format', 'matrix');
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(JSON.parse(all.stdout).include.map((x) => x.part),
    ['europe__hungary', 'europe__united-kingdom', 'europe__ireland-and-northern-ireland', 'europe__kosovo']);
  assert.match(all.stderr, /europe\/austria \(no city list for AT\)/);
  assert.match(all.stderr, /europe\/dach \(countries: AT,CH,DE\)|europe\/dach \(countries: DE,AT,CH\)|europe\/dach \(countries: /);
  assert.equal(run().stdout.trim().split('\n').length, 4, 'TSV output when no --format');
  const one = run('--format', 'matrix', '--only', 'szeged,dublin');
  assert.equal(one.status, 0, one.stderr);
  assert.deepEqual(JSON.parse(one.stdout).include.map((x) => x.region), ['europe/hungary', 'europe/ireland-and-northern-ireland']);
  const bad = run('--only', 'szeged,nowhere');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /not found.*nowhere/);
  assert.notEqual(run('--only', 'Bad_ID').status, 0);
});
