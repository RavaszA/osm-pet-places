// parks/scripts/build-parks.mjs - for every city of a country: the largest free circles inside public green areas (away from roads, water, railways,
// schools, playgrounds, forests and private land), from a Geofabrik extract. Two modes (exactly one):
//
//  1) REGION: one downloaded region (.pbf) -> a part file in --parts-dir (the large .pbf can be deleted afterwards)
//     node parks/scripts/build-parks.mjs --region europe/hungary --index work/index-v1.json --pbf hungary-latest.osm.pbf --parts-dir work/parts --pg-url postgres://.../parks_scratch
//       [--work-dir <dir>] [--only id1,id2] [--shard k/N] [--statement-timeout 300] [--city-seq-dir <dir>] [--cities-dir parks/cities] [--params parks/params.json]
//     Steps: osmium tags-filter (green areas + excluding features) -> ONE `osmium export` of the whole filtered file (GeoJSON sequence, streamed) -> loaded once into an unlogged
//     feature table of the scratch database with a GiST index (dropped at the end) -> per city: the features meeting the city's bounding box (the circle box + the exclusion buffer + 25 m,
//     the same area the former per-city extract covered) -> classification -> PostGIS (TEMP tables) -> circles. No per-city osmium run: memory does not depend on the number of cities.
//     The part holds EVERY circle of a city (no per-city limit). A --only run also logs the circles of each city (at most 40, largest area first).
//     --only: just these city ids (a small trial run; only [a-z0-9-] and commas). --statement-timeout <seconds> (default 300; 0 = none): a city whose PostGIS work takes longer is skipped
//     (stats.timeout = 1, no circles) and the run goes on. Every city is logged: loaded areas/excluding features, WKT size, PostGIS time.
//     A SPLIT region (a sub-region of a `split` parent in scripts/regions.json, e.g. north-america/us/california) holds only part of its country: only the cities whose circle (radius + exclusion
//     buffer) meets the bounding box of the PBF header (osmium fileinfo) are computed; a header without a bounding box is an error. A city on a border is in the parts on both sides (merged by the union of the circles).
//     --shard k/N: only every N-th city of the (id-sorted) list, starting with the k-th; the part file is <region part>--s<k>of<N>.json. The plan sets it for countries longer than maxCitiesPerJob (or their maxCitiesPerJobByCountry entry, parks-config.json);
//     a run without it warns when the region has more cities than that.
//     --city-seq-dir keeps the per-city GeoJSON sequences (<id>.geojsonseq) for checks. (--batch and --strategy of the former extract-based version are ignored.)
//  2) MERGE: the parts in --parts-dir -> data/<COUNTRY>.json and out/<COUNTRY>.html. Per country, in this order: a city in several parts gets the union of their circles (a part in which the city
//     timed out adds nothing and does not remove the circles of another part), a green area shared by cities stays with the nearest one, the cleaning, then the maxPerCity largest per city,
//     then unique names. The summary (circles before / after per country, empty cities, timed-out cities, cities with a broken coastline, cities that lost all circles) is logged and appended to GITHUB_STEP_SUMMARY when that is set.
//     node parks/scripts/build-parks.mjs --merge --parts-dir work/parts [--data-dir parks/data] [--out-dir parks/out] [--countries HU,GB] [--allow-shrink] [--patch] [--exclude-file scripts/parks-exclude.json]
//     Both paths (full and --patch) end with the cleaning of parks-lib.mjs cleanParks: the refs of the exclusion list are dropped and one circle per centre is kept within a city.
//     --patch: the parts hold only some cities (a --only run): ONLY those cities are replaced in the EXISTING data/<COUNTRY>.json, every other city stays byte for byte (unless the cleaning removes a circle of it, e.g. after a new exclusion);
//     a city that hit the statement timeout keeps its existing circles. A green area already held by an untouched city stays with it (the new city does not take it over).
//
// Needs `osmium` (osmium-tool) for REGION. The pg package (parks/package.json) and a PostGIS database whose name contains scratch, tmp, temp or parks
// (--pg-url or PARKS_DATABASE_URL). Output is deterministic. Data: (c) OpenStreetMap contributors, ODbL.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { spawnSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseRegionIndex, parseAssignments, regionCountry, regionPartName, REGION_PATH_RE } from '../../scripts/pet-places-lib.mjs';
import {
  OSMIUM_FILTERS, classifyGeoJsonLines, computeCircles, cityBbox, mergeParts, dedupeSharedParks, buildCountryFile, renderCountryFile,
  validateParams, parseCityList, assertScratchDatabase, ODBL_NOTICE, isStatementTimeout, wktBytes,
  splitParents, isSplitRegion, readPbfBoxes, citiesInBoxes, parseShard, selectShard, shardedPartName, partsForMerge, maxCitiesFor,
  loadFeatureTable, dropFeatureTable, featureLinesInBox, FEATURE_TABLE, cleanParks, readParkExcludeFile, unknownExcludeRefs,
  capPerCity, ensureUniqueNames, largestFeatures,
} from './parks-lib.mjs';
import { renderCountryPage } from './parks-html.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARKS_DIR = path.join(__dirname, '..');
const FLAGS = new Set(['merge', 'allow-shrink', 'patch']);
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

/** One line of free memory (and disk of the working directory), to see the cause if the runner is ever shut down. */
function resourceLine(dir) {
  let disk = '';
  try {
    const r = spawnSync('df', ['-h', '--output=avail', dir], { encoding: 'utf-8' });
    if (r.status === 0) disk = `, free disk ${String(r.stdout).trim().split('\n').pop().trim()}`;
  } catch { /* df not available: memory only */ }
  return `free memory ${Math.round(os.freemem() / 1048576)} MB of ${Math.round(os.totalmem() / 1048576)} MB${disk}`;
}

/**
 * The lines of ONE `osmium export` of a whole (filtered) file, streamed: GeoJSON sequence, linestring and polygon geometries, ids as w<n> / a<n> (type_id).
 * An async generator; a failed or missing osmium is an error with the exact command (raised after the last line).
 */
export async function* osmiumExportLines(pbf, spawnFn = spawn) {
  const args = ['export', pbf, '-f', 'geojsonseq', '--geometry-types=linestring,polygon', '-u', 'type_id'];
  const child = spawnFn('osmium', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
  const done = new Promise((resolve) => { child.on('error', (e) => resolve({ error: e })); child.on('close', (code) => resolve({ code })); });
  yield* createInterface({ input: child.stdout, crlfDelay: Infinity });
  const r = await done;
  if (r.error?.code === 'ENOENT') throw new Error(`osmium was not found. Install: apt-get install -y osmium-tool, then run: osmium ${args.join(' ')}`);
  if (r.error) throw r.error;
  if (r.code !== 0) throw new Error(`osmium failed (osmium export, exit code ${r.code}): ${stderr.trim()}`);
}

const LOG_CIRCLES = 40;

/** The log lines of a city's circles for a partial run (largest area first, as the part lists them). */
export function circleLogLines(cityId, circles, stats = {}, max = LOG_CIRCLES) {
  const sea = `sea pieces ${stats.seaPieces ?? 0}, broken coastline ${stats.seaConflicts ?? 0}`;
  const head = `  city ${cityId}: ${circles.length} candidate circles${circles.length > max ? `, the ${max} largest areas` : ''} (${sea}):`;
  return [head, ...[...circles].sort((a, b) => b.areaM2 - a.areaM2 || (a.ref < b.ref ? -1 : 1)).slice(0, max)
    .map((c) => `    ${c.ref} ${JSON.stringify(c.name)} center ${c.center[1]},${c.center[0]} (lat,lon) radius ${c.radiusM} m area ${c.areaM2} m2`)];
}

/** One city: its features from the region table, classification, PostGIS. @returns { circles, stats } */
export async function processCity({ client, city, params, citySeqDir, statementTimeoutMs }) {
  // the loaded area is wider than the analysed circle box by the exclusion buffer plus a safety margin: every excluding feature that can touch a clipped park is inside
  const margin = params.exclusionBufferM + 25;
  const loadBbox = cityBbox(city, city.radiusM, margin);
  const lines = await featureLinesInBox(client, loadBbox);
  if (citySeqDir) { mkdirSync(citySeqDir, { recursive: true }); writeFileSync(path.join(citySeqDir, `${city.id}.geojsonseq`), lines.map((l) => `${l}\n`).join('')); }
  const feats = classifyGeoJsonLines(lines, { lat: city.lat, lon: city.lon, radiusM: city.radiusM });
  console.log(`  city ${city.id}: ${feats.parks.length} green areas, ${feats.excl.length} excluding features, WKT ${Math.round((wktBytes(feats.parks) + wktBytes(feats.excl)) / 1024)} kB; PostGIS ...`);
  const t0 = Date.now();
  try {
    const r = await computeCircles(client, city, feats, params, params.minRadiusM, { clipBbox: cityBbox(city, city.radiusM, 0), loadBbox, statementTimeoutMs });
    if (r.stats.seaConflicts) console.warn(`  city ${city.id}: ${r.stats.seaConflicts} piece(s) with a contradicting or broken coastline, counted as sea`);
    console.log(`  city ${city.id}: ${r.circles.length} circles, PostGIS ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return { circles: r.circles, stats: { ...r.stats, lines: feats.stats.lines, bad: feats.stats.bad } };
  } catch (err) {
    if (!isStatementTimeout(err)) throw err;
    console.warn(`  city ${city.id}: TIMEOUT after ${((Date.now() - t0) / 1000).toFixed(1)} s (statement timeout ${statementTimeoutMs / 1000} s) - skipped, no circles`);
    console.warn(`  city ${city.id}: most points: ${largestFeatures(feats).map((f) => `${f.ref} (${f.role}, ${f.points} points)`).join('; ')}`);
    return { circles: [], stats: { timeout: 1, lines: feats.stats.lines, bad: feats.stats.bad } };
  }
}

function readParams(file) { return validateParams(JSON.parse(readFileSync(file, 'utf-8'))); }

async function regionMode(args) {
  const region = args.region;
  if (!REGION_PATH_RE.test(region)) throw new Error('--region must be a Geofabrik path (e.g. europe/hungary): lowercase letters, digits, hyphens, slashes.');
  for (const k of ['index', 'pbf', 'parts-dir']) if (!args[k]) throw new Error(`Required: --${k}`);
  if (!existsSync(args.pbf)) throw new Error(`The input file does not exist: ${args.pbf}`);
  const info = parseRegionIndex(JSON.parse(readFileSync(args.index, 'utf-8'))).get(region);
  if (!info) throw new Error(`Region ${region} is not in the Geofabrik index.`);
  const regionsFile = path.join(PARKS_DIR, '..', 'scripts', 'regions.json');
  const regionsJson = existsSync(regionsFile) ? JSON.parse(readFileSync(regionsFile, 'utf-8')) : {};
  const assign = parseAssignments(regionsJson.assign ?? {});
  const country = regionCountry(info, assign.get(region)); // an assigned region (e.g. Ireland + Northern Ireland -> IE) uses that country's city list
  if (country === null) { console.warn(`Skipped: ${region} (it covers ${info.countries.length} countries: ${info.countries.join(',') || '-'}).`); return; }
  const citiesDir = args['cities-dir'] ?? path.join(PARKS_DIR, 'cities');
  const cityFile = path.join(citiesDir, `${country}.json`);
  if (!existsSync(cityFile)) { console.warn(`Skipped: ${region} (no city list ${path.basename(cityFile)}).`); return; }
  const params = readParams(args.params ?? path.join(PARKS_DIR, 'params.json'));
  let cities = parseCityList(JSON.parse(readFileSync(cityFile, 'utf-8')));
  if (args.only) {
    if (!ONLY_RE.test(args.only)) throw new Error('--only must be comma-separated city ids: lowercase letters, digits, hyphens.');
    const only = new Set(args.only.split(',')); cities = cities.filter((c) => only.has(c.id));
  }
  const shard = args.shard === undefined ? null : parseShard(args.shard);
  const maxPerJob = maxCitiesFor(JSON.parse(readFileSync(path.join(__dirname, 'parks-config.json'), 'utf-8')), country);
  if (isSplitRegion(region, splitParents(regionsJson))) {
    const boxes = readPbfBoxes(args.pbf);
    const before = cities.length;
    cities = citiesInBoxes(cities, boxes, params.exclusionBufferM);
    console.log(`${region}: split region - ${cities.length} of ${before} cities of ${country} meet the PBF bounding box ${boxes.map((b) => `(${b.join(',')})`).join(' ')}.`);
  }
  if (cities.length > maxPerJob && !shard) console.warn(`WARNING ${region}: ${cities.length} cities in one job (more than the limit of ${maxPerJob} for ${country}, parks-config.json); use --shard k/N to split the work, the job may hit the time limit.`);
  if (shard) { const all = cities.length; cities = selectShard(cities, shard.k, shard.n); console.log(`${region}: shard ${shard.k}/${shard.n}: ${cities.length} of ${all} cities.`); }
  const pgUrl = args['pg-url'] ?? process.env.PARKS_DATABASE_URL;
  if (!pgUrl) throw new Error('Required: --pg-url or PARKS_DATABASE_URL (a scratch PostGIS database).');
  assertScratchDatabase(pgUrl);
  for (const k of ['batch', 'strategy']) if (args[k] !== undefined) console.warn(`--${k} is ignored (the region is exported once; there is no per-city extract any more).`);
  const timeoutS = args['statement-timeout'] === undefined ? 300 : Number(args['statement-timeout']);
  if (!Number.isFinite(timeoutS) || timeoutS < 0) throw new Error('--statement-timeout must be a number of seconds (0 = none).');
  const statementTimeoutMs = Math.round(timeoutS * 1000);
  const workDir = args['work-dir'] ?? path.join(PARKS_DIR, '..', 'work', 'parks-tmp');
  mkdirSync(workDir, { recursive: true });
  const started = Date.now();
  const filtered = path.join(workDir, 'filtered.osm.pbf');
  runOsmium(['tags-filter', args.pbf, ...OSMIUM_FILTERS, '-o', filtered, '--overwrite']);
  console.log(`${region}: filtered to ${(statSync(filtered).size / 1e6).toFixed(1)} MB; ${cities.length} cities of ${country}; ${resourceLine(workDir)}.`);
  const client = new pg.Client({ connectionString: pgUrl });
  await client.connect();
  const result = {};
  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS postgis');
    const tLoad = Date.now();
    const load = await loadFeatureTable(client, osmiumExportLines(filtered), { log: (m) => console.log(`${m}; ${resourceLine(workDir)}`) });
    const size = (await client.query(`SELECT pg_size_pretty(pg_total_relation_size('${FEATURE_TABLE}')) AS s`)).rows[0].s;
    console.log(`${region}: exported once: ${load.lines} lines, ${load.loaded} loaded into the feature table (${size}, indexed) in ${Math.round((Date.now() - tLoad) / 1000)} s; bad ${load.bad}, failed ${load.failed}; ${resourceLine(workDir)}`);
    let n = 0;
    for (const city of cities) {
      result[city.id] = await processCity({ client, city, params, citySeqDir: args['city-seq-dir'], statementTimeoutMs });
      if (args.only) console.log(circleLogLines(city.id, result[city.id].circles, result[city.id].stats).join('\n'));
      if (++n % 10 === 0 || n === cities.length) console.log(`  ${n}/${cities.length} cities done; ${resourceLine(workDir)}`);
    }
  } finally {
    await dropFeatureTable(client).catch(() => {});
    await client.end();
    rmSync(filtered, { force: true });
  }
  mkdirSync(args['parts-dir'], { recursive: true });
  const dest = path.join(args['parts-dir'], `${shardedPartName(regionPartName(region), shard)}.json`);
  writeFileSync(dest, JSON.stringify({ region, country, ...(shard ? { shard: `${shard.k}/${shard.n}` } : {}), cities: result }));
  const circles = Object.values(result).reduce((n, c) => n + c.circles.length, 0);
  const timedOut = Object.entries(result).filter(([, c]) => c.stats?.timeout).map(([id]) => id);
  console.log(`${region}: ${circles} circles in ${Object.keys(result).length} cities (${Math.round((Date.now() - started) / 1000)} s); part: ${dest}`);
  if (timedOut.length) console.warn(`${region}: ${timedOut.length} cities skipped by statement timeout: ${timedOut.join(', ')}`);
}

const SUM_KEYS = ['parksFound', 'belowMinArea', 'fullyExcluded', 'tooSmall', 'kept', 'lines', 'bad', 'timeout'];

/**
 * --patch: the circles of the cities in `parts` replace those cities in the existing file; every other city is kept as it is.
 * @returns { byCity, replaced: string[], timedOut: string[], heldByOthers: number, dropped: number }
 */
export function patchCities({ existing, parts, cities, params }) {
  if (!existing) throw new Error('--patch needs an existing data file for the country (use a full run first).');
  const known = new Set(cities.map((c) => c.id));
  const replaced = new Set(), timedOut = new Set();
  for (const p of parts) for (const [id, v] of Object.entries(p.cities)) {
    if (!known.has(id)) throw new Error(`--patch: city ${id} is not in the city list.`);
    if (v.stats?.timeout) timedOut.add(id); else replaced.add(id);
  }
  for (const id of timedOut) replaced.delete(id);
  const merged = mergeParts(parts.map((p) => Object.fromEntries(Object.entries(p.cities).filter(([id]) => replaced.has(id)).map(([id, v]) => [id, v.circles]))));
  for (const id of replaced) merged[id] ??= [];
  const untouched = Object.fromEntries(Object.entries(existing.cities).filter(([id]) => !replaced.has(id)));
  const held = new Set(Object.values(untouched).flat().map((c) => c.ref));
  let heldByOthers = 0;
  const free = Object.fromEntries(Object.entries(merged).map(([id, l]) => [id, l.filter((c) => { const h = held.has(c.ref); if (h) heldByOthers++; return !h; })]));
  const centers = new Map(cities.map((c) => [c.id, [c.lon, c.lat]]));
  const { byCity, dropped } = dedupeSharedParks(free, centers);
  return { byCity: { ...untouched, ...byCity }, replaced: [...replaced].sort(), timedOut: [...timedOut].sort(), heldByOthers, dropped, merged: byCity };
}

/** Builds one country's file and spot-check page from its parts. @returns { file, text, stats, dataFile } (null with `patch` when no city was replaced) */
export function buildCountry({ country, parts, cities, params, dataDir, outDir, allowShrink, patch = false, excludeRefs = new Set() }) {
  const dataFile = path.join(dataDir, `${country}.json`);
  const existing = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf-8')) : null;
  let byCity, dropped, patched = null;
  if (patch) {
    patched = patchCities({ existing, parts, cities, params });
    byCity = patched.byCity; dropped = patched.dropped + patched.heldByOthers;
    if (patched.timedOut.length) console.warn(`${country}: ${patched.timedOut.length} city(ies) hit the statement timeout and keep their existing circles: ${patched.timedOut.join(', ')}`);
    console.log(`${country}: patched ${patched.replaced.length} city(ies): ${patched.replaced.join(', ') || '-'}`);
    if (patched.replaced.length === 0) return null; // nothing to replace: the country's files stay untouched
  } else {
    const usable = partsForMerge(parts);
    for (const [id, regions] of usable.timedOut) console.warn(`${country}: city ${id} hit the statement timeout in ${regions.join(', ')}${usable.circles.some((p) => id in p) ? ' - the circles of its other part(s) are kept, those of the timed-out part are missing' : ' - it has no circles'}`);
    const merged = mergeParts(usable.circles);
    for (const c of cities) merged[c.id] ??= [];
    const centers = new Map(cities.map((c) => [c.id, [c.lon, c.lat]]));
    ({ byCity, dropped } = dedupeSharedParks(merged, centers));
  }
  const cleaned = cleanParks(byCity, excludeRefs);
  byCity = cleaned.byCity;
  // the limit and the unique names come last, and only for the cities computed now (in a patch the others stay as they are)
  const computed = patched ? patched.replaced : Object.keys(byCity);
  const capped = capPerCity(Object.fromEntries(computed.map((id) => [id, byCity[id] ?? []])), params.maxPerCity);
  for (const [id, list] of Object.entries(capped.byCity)) byCity[id] = ensureUniqueNames(list);
  const file = buildCountryFile(existing, country, byCity);
  const count = (f) => Object.values(f.cities).reduce((n, l) => n + l.length, 0);
  if (!allowShrink && existing && count(existing) > 0 && count(file) * 2 < count(existing)) {
    const err = new Error(`${country}: the new file (${count(file)} circles) is less than half of the existing one (${count(existing)}) - the input is probably incomplete (all parts of a country must be processed in ONE run). If the shrink is intended: --allow-shrink.`);
    err.computedFile = file; // for the summary of the run
    throw err;
  }
  const text = renderCountryFile(file);
  const stats = Object.fromEntries(SUM_KEYS.map((k) => [k, 0]));
  for (const p of parts) for (const v of Object.values(p.cities)) for (const k of SUM_KEYS) stats[k] += v.stats?.[k] ?? 0;
  stats.droppedByMaxPerCity = capped.dropped;
  stats.sharedWithOtherCity = dropped;
  stats.excluded = cleaned.excluded;
  stats.sameCenter = cleaned.sameCenter;
  stats.circles = count(file);
  stats.cities = cities.length;
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(dataFile, text);
  const spotInput = [];
  for (const c of [...cities].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (patched && !patched.replaced.includes(c.id)) continue; // untouched cities carry no clearance figure: the spot-check list covers the replaced ones
    for (const x of byCity[c.id] ?? []) spotInput.push({ cityId: c.id, name: x.name, ref: x.ref, radiusM: x.radiusM, clearanceM: x.clearanceM });
  }
  const { html, spot } = renderCountryPage({ country, cities, byCity, spotInput, circles: stats.circles });
  writeFileSync(path.join(outDir, `${country}.html`), html);
  return { file, text, stats, dataFile, spot, removedRefs: cleaned.removedRefs };
}

const SUMMARY_LIST = 50;
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The cities whose coastline was contradicting or broken in some part (that piece counted as sea), with the circles the merge leaves them; those left without one first.
 * @returns { id, circles, regions: { region, pieces }[] }[] the regions are only those with the problem
 */
export function brokenCoastCities(parts, byCity) {
  const found = new Map();
  for (const p of parts) for (const [id, v] of Object.entries(p.cities)) {
    if (!(v.stats?.seaConflicts > 0)) continue;
    if (!found.has(id)) found.set(id, []);
    found.get(id).push({ region: p.region, pieces: v.stats.seaConflicts });
  }
  return [...found].map(([id, regions]) => ({ id, circles: byCity[id]?.length ?? 0, regions: regions.sort((a, b) => byId(a.region, b.region)) }))
    .sort((a, b) => Number(a.circles > 0) - Number(b.circles > 0) || byId(a.id, b.id));
}

/**
 * The summary of a merge run (Markdown): circles before and after per country, empty cities, timed-out cities, cities with a broken coastline and cities that lost every circle.
 * The two last lists name at most `max` cities per country; the numbers are always complete.
 * @param rows [{ country, before, after, empty, timedOut: string[], broken: ReturnType<brokenCoastCities>, lost: string[] }]
 */
export function mergeSummary(rows, max = SUMMARY_LIST) {
  const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
  const out = ['## Parks merge', '', '| Country | Circles before | Circles after | Empty cities | Timed-out cities | Broken coastline | Lost all circles |', '|---|---:|---:|---:|---:|---:|---:|',
    ...rows.map((r) => `| ${r.country} | ${r.before} | ${r.after} | ${r.empty} | ${r.timedOut.length} | ${r.broken.length} | ${r.lost.length} |`),
    `| **Total** | ${sum((r) => r.before)} | ${sum((r) => r.after)} | ${sum((r) => r.empty)} | ${sum((r) => r.timedOut.length)} | ${sum((r) => r.broken.length)} | ${sum((r) => r.lost.length)} |`, ''];
  const late = rows.filter((r) => r.timedOut.length);
  out.push(late.length ? 'Timed-out cities:' : 'No city hit the statement timeout.', ...late.map((r) => `- ${r.country}: ${r.timedOut.join(', ')}`), '');
  const more = (list) => (list.length > max ? [`  - ... and ${list.length - max} more`] : []);
  const broken = rows.filter((r) => r.broken.length);
  out.push(broken.length ? 'Cities with a broken coastline (a piece counted as sea):' : 'No city had a broken coastline.',
    ...broken.flatMap((r) => [`- ${r.country}: ${r.broken.length}, without a circle ${r.broken.filter((c) => c.circles === 0).length}`,
      ...r.broken.slice(0, max).map((c) => {
        const where = c.regions.map((x) => `${x.region} (${x.pieces})`).join(', ');
        return c.circles === 0 ? `  - **${c.id}: 0 circles** - ${where}` : `  - ${c.id}: ${c.circles} circles - ${where}`;
      }),
      ...more(r.broken)]), '');
  const lost = rows.filter((r) => r.lost.length);
  out.push(lost.length ? 'Cities that lost all circles:' : 'No city lost all its circles.',
    ...lost.flatMap((r) => [`- ${r.country}: ${r.lost.length}`, `  - ${r.lost.slice(0, max).join(', ')}`, ...more(r.lost)]), '');
  return out.join('\n');
}

const readData = (dataFile) => (existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf-8')) : null);

/** Circle count and the number of listed cities without a circle, of a country's data (null: nothing). */
function dataCounts(data, cities) {
  return { circles: data ? Object.values(data.cities).reduce((n, l) => n + l.length, 0) : 0, empty: cities.filter((c) => !data?.cities[c.id]?.length).length };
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
  const excludeRefs = readParkExcludeFile(args['exclude-file'] ?? path.join(PARKS_DIR, '..', 'scripts', 'parks-exclude.json'));
  const removedRefs = new Set();
  const summary = [];
  try {
    for (const [country, parts] of byCountry) {
      if (only && !only.has(country)) continue;
      const cities = parseCityList(JSON.parse(readFileSync(path.join(citiesDir, `${country}.json`), 'utf-8')));
      const dataFile = path.join(dataDir, `${country}.json`);
      const old = readData(dataFile);
      const before = dataCounts(old, cities).circles;
      const timedOut = [...new Set(parts.flatMap((p) => Object.entries(p.cities).filter(([, v]) => v.stats?.timeout).map(([id]) => id)))].sort();
      // computed: what the merge made (also when it was not written); the two lists are about that
      const record = (computed, note = '') => {
        const now = dataCounts(readData(dataFile), cities);
        const byCity = (computed ?? old)?.cities ?? {};
        const lost = cities.map((c) => c.id).filter((id) => old?.cities[id]?.length && !byCity[id]?.length).sort(byId);
        summary.push({ country: `${country}${note}`, before, after: now.circles, empty: now.empty, timedOut, broken: brokenCoastCities(parts, byCity), lost });
      };
      let r;
      try { r = buildCountry({ country, parts, cities, params, dataDir, outDir, allowShrink: args['allow-shrink'] === true, patch: args.patch === true, excludeRefs }); }
      catch (err) { record(err.computedFile, ' (FAILED, not written)'); throw err; }
      record(r?.file);
      if (!r) { console.log(`${country}: no city of this country in the parts - files unchanged.`); continue; }
      const s = r.stats;
      for (const ref of r.removedRefs) removedRefs.add(ref);
      console.log(`${country}: ${s.circles} circles in ${s.cities} cities (version ${r.file.version}, ${(Buffer.byteLength(r.text) / 1e3).toFixed(1)} kB). ${ODBL_NOTICE}`);
      console.log(`  green areas found ${s.parksFound}: too small ${s.belowMinArea}, fully excluded ${s.fullyExcluded}, no room for a circle ${s.tooSmall}, over the per-city limit ${s.droppedByMaxPerCity}, kept by a nearer city ${s.sharedWithOtherCity}; input lines ${s.lines}, bad ${s.bad}, cities skipped by timeout ${s.timeout}`);
      console.log(`  cleaned: ${s.excluded} excluded by the list, ${s.sameCenter} with the same centre as a kept circle`);
      console.log(`  parts: ${parts.map((p) => p.region).join(', ')}`);
      console.log(`  spot-check suggestions:\n${r.spot.map((x) => `    ${x.cityId} / ${x.label} (${x.radiusM} m, free: ${x.clearanceM ?? '-'} m; ${x.why})`).join('\n')}`);
    }
  } finally {
    // also written when a country fails (e.g. the shrink protection): the countries done so far are listed
    if (summary.length) {
      const text = mergeSummary(summary);
      console.log(text);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    }
  }
  for (const ref of unknownExcludeRefs(excludeRefs, dataDir, removedRefs)) console.warn(`WARNING: excluded ref ${ref} was not found (a wrong identifier, or already removed).`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (Boolean(args.merge) === (args.region !== undefined)) throw new Error('Exactly one mode is required: --region <path> or --merge.');
  if (args.merge) mergeMode(args); else await regionMode(args);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
