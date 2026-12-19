// parks/scripts/build-parks.mjs - for every city of a country: the largest free circles inside public green areas (away from roads, water, railways,
// schools, playgrounds, forests and private land), from a Geofabrik extract. Two modes (exactly one):
//
//  1) REGION: one downloaded region (.pbf) -> a part file in --parts-dir (the large .pbf can be deleted afterwards)
//     node parks/scripts/build-parks.mjs --region europe/hungary --index work/index-v1.json --pbf hungary-latest.osm.pbf --parts-dir work/parts --pg-url postgres://.../parks_scratch
//       [--work-dir <dir>] [--only id1,id2] [--statement-timeout 300] [--batch 10] [--strategy complete_ways|smart] [--city-seq-dir <dir>] [--cities-dir parks/cities] [--params parks/params.json]
//     Steps: osmium tags-filter (green areas + excluding features) -> per batch of cities one `osmium extract` (bounding boxes; the strategy is --strategy, default complete_ways; the batch
//     extracts are deleted right after the batch, and free memory/disk is logged per batch)
//     -> per city `osmium export` (GeoJSON sequence) -> classification -> PostGIS (TEMP tables of a scratch database) -> circles.
//     --only: just these city ids (a small trial run; only [a-z0-9-] and commas). --statement-timeout <seconds> (default 300; 0 = none): a city whose PostGIS work takes longer is skipped
//     (stats.timeout = 1, no circles) and the run goes on. Every city is logged: loaded areas/excluding features, WKT size, PostGIS time.
//     --city-seq-dir keeps the per-city GeoJSON sequences (<id>.geojsonseq) for checks.
//  2) MERGE: the parts in --parts-dir -> data/<COUNTRY>.json and out/<COUNTRY>.html (per country: parts merged, a green area shared by cities kept once)
//     node parks/scripts/build-parks.mjs --merge --parts-dir work/parts [--data-dir parks/data] [--out-dir parks/out] [--countries HU,GB] [--allow-shrink]
//
// Needs `osmium` (osmium-tool) for REGION. The pg package (parks/package.json) and a PostGIS database whose name contains scratch, tmp, temp or parks
// (--pg-url or PARKS_DATABASE_URL). Output is deterministic. Data: (c) OpenStreetMap contributors, ODbL.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync, copyFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseRegionIndex, regionPartName, REGION_PATH_RE } from '../../scripts/pet-places-lib.mjs';
import {
  OSMIUM_FILTERS, classifyGeoJsonLines, computeCircles, cityBbox, mergeParts, dedupeSharedParks, buildCountryFile, renderCountryFile,
  validateParams, parseCityList, assertScratchDatabase, ODBL_NOTICE, isStatementTimeout, wktBytes,
} from './parks-lib.mjs';
import { renderParksHtml, suggestSpotChecks } from './parks-html.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARKS_DIR = path.join(__dirname, '..');
const FLAGS = new Set(['merge', 'allow-shrink']);
const SPOT_CHECKS = 10;
const ONLY_RE = /^[a-z0-9-]+(,[a-z0-9-]+)*$/;

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unknown argument: ${a}`);
    const k = a.slice(2);
    if (FLAGS.has(k)) { out[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`The value of --${k} is missing.`);
    out[k] = v;
  }
  return out;
}

/** Runs one osmium command; a missing binary or a failure is an error with the exact command. */
export function runOsmium(args, run = spawnSync) {
  const r = run('osmium', args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error?.code === 'ENOENT') throw new Error(`osmium was not found. Install: apt-get install -y osmium-tool, then run: osmium ${args.join(' ')}`);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`osmium failed (osmium ${args[0]}, exit code ${r.status}): ${String(r.stderr ?? '').trim()}`);
}

/** The osmium extract configuration of one batch: a bounding box per city, written to <dir>/c<i>.osm.pbf. */
export function extractConfig(dir, cities, marginM) {
  return { directory: dir, extracts: cities.map((c, i) => ({ output: `c${i}.osm.pbf`, bbox: cityBbox(c, c.radiusM, marginM) })) };
}

export const EXTRACT_STRATEGIES = ['complete_ways', 'smart'];

/** One line of free memory (and disk of the working directory), to see the cause if the runner is ever shut down. */
function resourceLine(dir) {
  let disk = '';
  try {
    const r = spawnSync('df', ['-h', '--output=avail', dir], { encoding: 'utf-8' });
    if (r.status === 0) disk = `, free disk ${String(r.stdout).trim().split('\n').pop().trim()}`;
  } catch { /* df not available: memory only */ }
  return `free memory ${Math.round(os.freemem() / 1048576)} MB of ${Math.round(os.totalmem() / 1048576)} MB${disk}`;
}

const lineReader = (file) => readFileSync(file, 'utf-8').split('\n');

/** Processes one batch of cities from the filtered file. @returns Record<cityId, { circles, stats }> */
async function processBatch({ client, filtered, batch, workDir, params, citySeqDir, strategy, statementTimeoutMs }) {
  const dir = path.join(workDir, 'extracts');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cfgFile = path.join(workDir, 'extract.json');
  // the loaded area is wider than the analysed circle box by the exclusion buffer plus a safety margin: every excluding feature that can touch a clipped park is inside
  const margin = params.exclusionBufferM + 25;
  writeFileSync(cfgFile, JSON.stringify(extractConfig(dir, batch, margin)));
  runOsmium(['extract', '-c', cfgFile, '-s', strategy, '--overwrite', filtered]);
  const out = {};
  for (let i = 0; i < batch.length; i++) {
    const city = batch[i];
    const pbf = path.join(dir, `c${i}.osm.pbf`);
    const seq = path.join(dir, `c${i}.geojsonseq`);
    runOsmium(['export', pbf, '-f', 'geojsonseq', '--geometry-types=linestring,polygon', '-u', 'type_id', '-o', seq, '--overwrite']);
    if (citySeqDir) { mkdirSync(citySeqDir, { recursive: true }); copyFileSync(seq, path.join(citySeqDir, `${city.id}.geojsonseq`)); }
    const feats = classifyGeoJsonLines(lineReader(seq), { lat: city.lat, lon: city.lon, radiusM: city.radiusM });
    console.log(`  city ${city.id}: ${feats.parks.length} green areas, ${feats.excl.length} excluding features, WKT ${Math.round((wktBytes(feats.parks) + wktBytes(feats.excl)) / 1024)} kB; PostGIS ...`);
    const t0 = Date.now();
    try {
      const r = await computeCircles(client, city, feats, params, params.minRadiusM, { clipBbox: cityBbox(city, city.radiusM, 0), statementTimeoutMs });
      out[city.id] = { circles: r.circles, stats: { ...r.stats, lines: feats.stats.lines, bad: feats.stats.bad } };
      console.log(`  city ${city.id}: ${r.circles.length} circles, PostGIS ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    } catch (err) {
      if (!isStatementTimeout(err)) throw err;
      out[city.id] = { circles: [], stats: { timeout: 1, lines: feats.stats.lines, bad: feats.stats.bad } };
      console.warn(`  city ${city.id}: TIMEOUT after ${((Date.now() - t0) / 1000).toFixed(1)} s (statement timeout ${statementTimeoutMs / 1000} s) - skipped, no circles`);
    }
    rmSync(pbf, { force: true }); rmSync(seq, { force: true });
  }
  rmSync(dir, { recursive: true, force: true }); // the batch extracts are not needed any more
  return out;
}

function readParams(file) { return validateParams(JSON.parse(readFileSync(file, 'utf-8'))); }

async function regionMode(args) {
  const region = args.region;
  if (!REGION_PATH_RE.test(region)) throw new Error('--region must be a Geofabrik path (e.g. europe/hungary): lowercase letters, digits, hyphens, slashes.');
  for (const k of ['index', 'pbf', 'parts-dir']) if (!args[k]) throw new Error(`Required: --${k}`);
  if (!existsSync(args.pbf)) throw new Error(`The input file does not exist: ${args.pbf}`);
  const info = parseRegionIndex(JSON.parse(readFileSync(args.index, 'utf-8'))).get(region);
  if (!info) throw new Error(`Region ${region} is not in the Geofabrik index.`);
  if (info.countries.length !== 1) { console.warn(`Skipped: ${region} (it covers ${info.countries.length} countries: ${info.countries.join(',') || '-'}).`); return; }
  const country = info.countries[0];
  const citiesDir = args['cities-dir'] ?? path.join(PARKS_DIR, 'cities');
  const cityFile = path.join(citiesDir, `${country}.json`);
  if (!existsSync(cityFile)) { console.warn(`Skipped: ${region} (no city list ${path.basename(cityFile)}).`); return; }
  const params = readParams(args.params ?? path.join(PARKS_DIR, 'params.json'));
  let cities = parseCityList(JSON.parse(readFileSync(cityFile, 'utf-8')));
  if (args.only) {
    if (!ONLY_RE.test(args.only)) throw new Error('--only must be comma-separated city ids: lowercase letters, digits, hyphens.');
    const only = new Set(args.only.split(',')); cities = cities.filter((c) => only.has(c.id));
  }
  const pgUrl = args['pg-url'] ?? process.env.PARKS_DATABASE_URL;
  if (!pgUrl) throw new Error('Required: --pg-url or PARKS_DATABASE_URL (a scratch PostGIS database).');
  assertScratchDatabase(pgUrl);
  const batchSize = args.batch ? Number(args.batch) : 10;
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('--batch must be a positive integer.');
  const timeoutS = args['statement-timeout'] === undefined ? 300 : Number(args['statement-timeout']);
  if (!Number.isFinite(timeoutS) || timeoutS < 0) throw new Error('--statement-timeout must be a number of seconds (0 = none).');
  const statementTimeoutMs = Math.round(timeoutS * 1000);
  const strategy = args.strategy ?? 'complete_ways';
  if (!EXTRACT_STRATEGIES.includes(strategy)) throw new Error(`--strategy must be one of: ${EXTRACT_STRATEGIES.join(', ')}.`);
  const workDir = args['work-dir'] ?? path.join(PARKS_DIR, '..', 'work', 'parks-tmp');
  mkdirSync(workDir, { recursive: true });
  const started = Date.now();
  const filtered = path.join(workDir, 'filtered.osm.pbf');
  runOsmium(['tags-filter', args.pbf, ...OSMIUM_FILTERS, '-o', filtered, '--overwrite']);
  console.log(`${region}: filtered to ${(statSync(filtered).size / 1e6).toFixed(1)} MB; ${cities.length} cities of ${country}; strategy ${strategy}, batch ${batchSize}; ${resourceLine(workDir)}.`);
  const client = new pg.Client({ connectionString: pgUrl });
  await client.connect();
  const result = {};
  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS postgis');
    for (let i = 0; i < cities.length; i += batchSize) {
      const batch = cities.slice(i, i + batchSize);
      Object.assign(result, await processBatch({ client, filtered, batch, workDir, params, citySeqDir: args['city-seq-dir'], strategy, statementTimeoutMs }));
      console.log(`  ${Math.min(i + batchSize, cities.length)}/${cities.length} cities done; ${resourceLine(workDir)}`);
    }
  } finally {
    await client.end();
    rmSync(filtered, { force: true });
    rmSync(path.join(workDir, 'extracts'), { recursive: true, force: true });
  }
  mkdirSync(args['parts-dir'], { recursive: true });
  const dest = path.join(args['parts-dir'], `${regionPartName(region)}.json`);
  writeFileSync(dest, JSON.stringify({ region, country, cities: result }));
  const circles = Object.values(result).reduce((n, c) => n + c.circles.length, 0);
  const timedOut = Object.entries(result).filter(([, c]) => c.stats?.timeout).map(([id]) => id);
  console.log(`${region}: ${circles} circles in ${Object.keys(result).length} cities (${Math.round((Date.now() - started) / 1000)} s); part: ${dest}`);
  if (timedOut.length) console.warn(`${region}: ${timedOut.length} cities skipped by statement timeout: ${timedOut.join(', ')}`);
}

const SUM_KEYS = ['parksFound', 'belowMinArea', 'fullyExcluded', 'tooSmall', 'droppedByMaxPerCity', 'kept', 'lines', 'bad', 'timeout'];

/** Builds one country's file and spot-check page from its parts. @returns { file, text, stats, dataFile } */
export function buildCountry({ country, parts, cities, params, dataDir, outDir, allowShrink }) {
  const merged = mergeParts(parts.map((p) => Object.fromEntries(Object.entries(p.cities).map(([id, v]) => [id, v.circles]))), params.maxPerCity);
  for (const c of cities) merged[c.id] ??= [];
  const centers = new Map(cities.map((c) => [c.id, [c.lon, c.lat]]));
  const { byCity, dropped } = dedupeSharedParks(merged, centers);
  const dataFile = path.join(dataDir, `${country}.json`);
  const existing = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf-8')) : null;
  const file = buildCountryFile(existing, country, byCity);
  const count = (f) => Object.values(f.cities).reduce((n, l) => n + l.length, 0);
  if (!allowShrink && existing && count(existing) > 0 && count(file) * 2 < count(existing)) {
    throw new Error(`${country}: the new file (${count(file)} circles) is less than half of the existing one (${count(existing)}) - the input is probably incomplete (all parts of a country must be processed in ONE run). If the shrink is intended: --allow-shrink.`);
  }
  const text = renderCountryFile(file);
  const stats = Object.fromEntries(SUM_KEYS.map((k) => [k, 0]));
  for (const p of parts) for (const v of Object.values(p.cities)) for (const k of SUM_KEYS) stats[k] += v.stats?.[k] ?? 0;
  stats.sharedWithOtherCity = dropped;
  stats.circles = count(file);
  stats.cities = cities.length;
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(dataFile, text);
  const rows = [];
  const spotInput = [];
  for (const c of [...cities].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const circles = byCity[c.id] ?? [];
    rows.push({ id: c.id, lat: c.lat, lon: c.lon, parks: circles.map((x) => ({ name: x.name, ref: x.ref, center: x.center, radiusM: x.radiusM })) });
    for (const x of circles) spotInput.push({ cityId: c.id, name: x.name, ref: x.ref, radiusM: x.radiusM, clearanceM: x.clearanceM });
  }
  const countryName = (() => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(country) ?? country; } catch { return country; } })();
  const spot = suggestSpotChecks(spotInput, SPOT_CHECKS);
  writeFileSync(path.join(outDir, `${country}.html`), renderParksHtml({ country, countryName, cities: rows, spot, totals: { cities: cities.length, circles: stats.circles } }));
  return { file, text, stats, dataFile, spot };
}

function mergeMode(args) {
  if (!args['parts-dir'] || !existsSync(args['parts-dir'])) throw new Error('Required: --parts-dir <existing dir> (the region parts).');
  const params = readParams(args.params ?? path.join(PARKS_DIR, 'params.json'));
  const citiesDir = args['cities-dir'] ?? path.join(PARKS_DIR, 'cities');
  const dataDir = args['data-dir'] ?? path.join(PARKS_DIR, 'data');
  const outDir = args['out-dir'] ?? path.join(PARKS_DIR, 'out');
  const byCountry = new Map();
  for (const n of readdirSync(args['parts-dir']).filter((f) => f.endsWith('.json')).sort()) {
    const part = JSON.parse(readFileSync(path.join(args['parts-dir'], n), 'utf-8'));
    if (!/^[A-Z]{2}$/.test(part.country ?? '') || typeof part.cities !== 'object') throw new Error(`${n}: not a part file.`);
    if (!byCountry.has(part.country)) byCountry.set(part.country, []);
    byCountry.get(part.country).push(part);
  }
  if (byCountry.size === 0) throw new Error('There is no part file in --parts-dir.');
  const only = args.countries ? new Set(args.countries.split(',')) : null;
  for (const [country, parts] of byCountry) {
    if (only && !only.has(country)) continue;
    const cities = parseCityList(JSON.parse(readFileSync(path.join(citiesDir, `${country}.json`), 'utf-8')));
    const r = buildCountry({ country, parts, cities, params, dataDir, outDir, allowShrink: args['allow-shrink'] === true });
    const s = r.stats;
    console.log(`${country}: ${s.circles} circles in ${s.cities} cities (version ${r.file.version}, ${(Buffer.byteLength(r.text) / 1e3).toFixed(1)} kB). ${ODBL_NOTICE}`);
    console.log(`  green areas found ${s.parksFound}: too small ${s.belowMinArea}, fully excluded ${s.fullyExcluded}, no room for a circle ${s.tooSmall}, over the per-city limit ${s.droppedByMaxPerCity}, kept by a nearer city ${s.sharedWithOtherCity}; input lines ${s.lines}, bad ${s.bad}, cities skipped by timeout ${s.timeout}`);
    console.log(`  parts: ${parts.map((p) => p.region).join(', ')}`);
    console.log(`  spot-check suggestions:\n${r.spot.map((x) => `    ${x.cityId} / ${x.label} (${x.radiusM} m, free: ${x.clearanceM ?? '-'} m; ${x.why})`).join('\n')}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (Boolean(args.merge) === (args.region !== undefined)) throw new Error('Exactly one mode is required: --region <path> or --merge.');
  if (args.merge) mergeMode(args); else await regionMode(args);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
