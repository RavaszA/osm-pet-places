// scripts/build-hiking-trails.mjs — builds the hiking trails data (marked hiking routes, OSM `route=hiking` relations) from OpenStreetMap extracts.
// Offline: no database, no network (downloading the .pbf is a separate step). Three modes (exactly one):
//
//  1) COUNTRY: one country from one or more inputs (--pbf and --routes are repeatable; a relation present twice is kept once, by id)
//     node scripts/build-hiking-trails.mjs --country HU --pbf hungary-latest.osm.pbf --extract-date 2026-12-21
//     node scripts/build-hiking-trails.mjs --country HU --routes filtered.trails.jsonl --extract-date 2026-12-21      (already extracted route lines)
//  2) REGION PART: filter one downloaded Geofabrik region into --parts-dir (<region>.trails.jsonl; the big .pbf can be deleted afterwards)
//     node scripts/build-hiking-trails.mjs --region europe/hungary --pbf hungary-latest.osm.pbf --parts-dir work/parts
//  3) MERGE: the parts in --parts-dir (europe__hungary.trails.jsonl or .osm.pbf), merged per country using the Geofabrik index-v1.json
//     node scripts/build-hiking-trails.mjs --index index-v1.json --parts-dir work/parts --extract-date 2026-12-21 [--countries HU,GB]
//     (a region covering several countries is skipped and reported; a country file may not shrink to less than half without --allow-shrink:
//      all parts of a country must be processed in ONE run)
//        [--data-dir <dir>] [--out-dir <dir>] [--work-dir <dir>] [--simplify-tolerance-m <n>] [--max-vertices <n>] [--max-name-length <n>]
//   (defaults: data/hiking-trails, out/hiking-trails; numbers from scripts/hiking-trails-config.json; temporary files under --work-dir, removed at the end)
//
// With --pbf the `osmium` tool (osmium-tool) is required: `tags-filter r/route=hiking` (member ways and nodes are kept), then `cat -f opl`; the OPL is read by this
// script (parseOplRoutes). `osmium export` is not used on purpose: it does not export relations. If osmium is missing the script stops with the exact command.
// Output (deterministic; committed): data/hiking-trails/<country>.json and out/hiking-trails/<country>.html (spot-check map).
// Raw .pbf and temporary files are never committed. Data: (c) OpenStreetMap contributors, ODbL - the output is a derived database.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, readdirSync, copyFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLinesOf, parseRegionIndex, groupPartsByCountry, partRegionPath, regionPartName, REGION_PATH_RE, ODBL_NOTICE } from './pet-places-lib.mjs';
import { buildTrails, renderTrailFile, nextTrailVersion, osmiumTrailCommands, parseOplRoutes, readOplLines, validateTrailFile } from './hiking-trails-lib.mjs';
import { renderTrailsHtml } from './hiking-trails-html.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');

const REPEATABLE = new Set(['pbf', 'routes']);
const FLAGS = new Set(['allow-shrink']);
const KNOWN = new Set(['country', 'region', 'index', 'pbf', 'routes', 'parts-dir', 'extract-date', 'data-dir', 'out-dir', 'work-dir', 'countries', 'simplify-tolerance-m', 'max-vertices', 'max-name-length', ...FLAGS]);

/** @returns {Record<string, string | string[]>} --pbf and --routes as arrays (repeatable), the rest as strings; --allow-shrink is a flag without a value */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unknown argument: ${a}`);
    const k = a.slice(2);
    if (!KNOWN.has(k)) throw new Error(`Unknown option: ${a}`);
    if (FLAGS.has(k)) { out[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`Missing value for --${k}.`);
    if (REPEATABLE.has(k)) (out[k] ??= []).push(v); else out[k] = v;
  }
  return out;
}

/** One .pbf input to route lines (a JSONL file under workDir): osmium tags-filter + cat to OPL, read and written line by line by this script; temporary files are removed. @returns the JSONL path */
export function extractRoutesWithOsmium(pbf, workDir, run = spawnSync, name = 'filtered') {
  const cmds = osmiumTrailCommands(pbf, workDir, name);
  for (const [cmd, args] of cmds) {
    const r = run(cmd, args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error?.code === 'ENOENT') {
      throw new Error(`osmium not found. Install it: apt-get install -y osmium-tool (Debian/Ubuntu), then run: ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    }
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`osmium failed (${cmd} ${args[0]}, exit code ${r.status}): ${String(r.stderr ?? '').trim()}`);
  }
  const filtered = cmds[0][1][cmds[0][1].indexOf('-o') + 1];
  const opl = cmds[1][1][cmds[1][1].indexOf('-o') + 1];
  const dest = path.join(workDir, `${name}.trails.jsonl`);
  const fd = openSync(dest, 'w');
  try {
    for (const route of parseOplRoutes(readOplLines(opl))) writeSync(fd, `${JSON.stringify(route)}\n`);
  } finally { closeSync(fd); }
  rmSync(filtered, { force: true }); rmSync(opl, { force: true });
  return dest;
}

const bytes = (t) => Buffer.byteLength(t);

/** Builds one country's file and spot-check map from the given route files (in the given order, one per relation id). @returns { file, text, stats, dataFile } */
export function buildCountry({ country, routeFiles, extractDate, dataDir, outDir, params, allowShrink = true, countryName }) {
  const { trails, stats } = buildTrails(readLinesOf(routeFiles), params);
  const dataFile = path.join(dataDir, `${country}.json`);
  const existing = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf-8')) : null;
  if (!allowShrink && existing && existing.trails.length > 0 && trails.length * 2 < existing.trails.length) {
    throw new Error(`${country}: the new file (${trails.length} lines) is less than half of the existing one (${existing.trails.length}) - the input is probably incomplete (all parts of a country must be processed in ONE run). For an intended shrink use --allow-shrink.`);
  }
  const file = { version: nextTrailVersion(existing, trails), country, extractDate, trails };
  const text = renderTrailFile(file);
  validateTrailFile(JSON.parse(text), country, { maxVertices: params.maxVertices, maxNameLength: params.maxNameLength });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(dataFile, text);
  writeFileSync(path.join(outDir, `${country}.html`), renderTrailsHtml({ country, countryName: countryName ?? country, trails, byColor: stats.byColor, extractDate }));
  return { file, text, stats, dataFile };
}

function report({ file, text, stats, dataFile }) {
  console.log(`${file.country}: ${stats.routes} routes, ${stats.pieces} lines (${stats.lines} input lines, skipped ${stats.skipped}, bad ${stats.bad}, duplicate ${stats.duplicates}, degenerate ${stats.degenerate}).`);
  for (const [k, n] of Object.entries(stats.byColor)) console.log(`  ${k}: ${n} routes`);
  console.log(`File: ${path.relative(process.cwd(), dataFile)} (${(bytes(text) / 1e6).toFixed(2)} MB, version ${file.version}). ${ODBL_NOTICE}`);
  if (bytes(text) > 25e6) console.warn('WARNING: the file is over 25 MB - check it before committing (use a larger tolerance).');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const modes = ['country', 'region', 'index'].filter((m) => args[m] !== undefined);
  if (modes.length === 0) throw new Error('One mode is required: --country <TWO-LETTER CODE> (e.g. HU), --region <path> or --index <index-v1.json>.');
  if (modes.length > 1) throw new Error(`Exactly one mode is required (--country, --region, --index), got: ${modes.map((m) => `--${m}`).join(', ')}.`);
  const mode = modes[0];
  const cfg = JSON.parse(readFileSync(path.join(__dirname, 'hiking-trails-config.json'), 'utf-8'));
  const num = (flag, dflt) => (args[flag] === undefined ? dflt : Number(args[flag]));
  const params = {
    simplifyToleranceM: num('simplify-tolerance-m', cfg.simplifyToleranceM),
    maxVertices: num('max-vertices', cfg.maxVertices),
    maxNameLength: num('max-name-length', cfg.maxNameLength),
  };
  if (!(params.simplifyToleranceM > 0) || !Number.isInteger(params.maxVertices) || params.maxVertices < 2 || !Number.isInteger(params.maxNameLength) || params.maxNameLength < 1) {
    throw new Error('Invalid parameter: simplifyToleranceM must be a positive number, maxVertices an integer of at least 2, maxNameLength a positive integer.');
  }
  const dataDir = args['data-dir'] ?? path.join(ROOT_DIR, 'data', 'hiking-trails');
  const outDir = args['out-dir'] ?? path.join(ROOT_DIR, 'out', 'hiking-trails');
  const needDate = () => {
    if (!args['extract-date'] || !/^\d{4}-\d{2}-\d{2}$/.test(args['extract-date'])) throw new Error('Required: --extract-date YYYY-MM-DD (the extract date; keeps the output deterministic).');
    return args['extract-date'];
  };

  const workDir = args['work-dir'] ? args['work-dir'] : mkdtempSync(path.join(tmpdir(), 'hiking-trails-'));
  mkdirSync(workDir, { recursive: true });
  try {
    if (mode === 'country') {
      const country = args.country;
      if (!/^[A-Z]{2}$/.test(country)) throw new Error('Required: --country <TWO-LETTER CODE> (e.g. HU).');
      const pbfs = args.pbf ?? []; const routes = args.routes ?? [];
      if (pbfs.length + routes.length === 0) throw new Error('At least one input is required: --pbf <file.osm.pbf> and/or --routes <file.trails.jsonl> (both repeatable).');
      const extractDate = needDate();
      const routeFiles = [];
      pbfs.forEach((f, i) => {
        if (!existsSync(f)) throw new Error(`Input file does not exist: ${f}`);
        routeFiles.push(extractRoutesWithOsmium(f, workDir, spawnSync, `part-${i}`));
      });
      for (const f of routes) { if (!existsSync(f)) throw new Error(`Input file does not exist: ${f}`); routeFiles.push(f); }
      report(buildCountry({ country, routeFiles, extractDate, dataDir, outDir, params }));
    } else if (mode === 'region') {
      const region = args.region;
      if (!REGION_PATH_RE.test(region)) throw new Error('--region is a Geofabrik path (e.g. europe/hungary): lower case, digits, hyphen, slash.');
      const pbfs = args.pbf ?? [];
      if (pbfs.length !== 1 || (args.routes ?? []).length) throw new Error('--region needs exactly one --pbf (and --parts-dir).');
      if (!args['parts-dir']) throw new Error('Required: --parts-dir <dir> (where the region parts go).');
      if (!existsSync(pbfs[0])) throw new Error(`Input file does not exist: ${pbfs[0]}`);
      const jsonl = extractRoutesWithOsmium(pbfs[0], workDir, spawnSync, 'region');
      mkdirSync(args['parts-dir'], { recursive: true });
      const dest = path.join(args['parts-dir'], `${regionPartName(region)}.trails.jsonl`);
      copyFileSync(jsonl, dest);
      console.log(`${region}: extract ready (${dest}).`);
    } else {
      const index = JSON.parse(readFileSync(args.index, 'utf-8'));
      if (!args['parts-dir'] || !existsSync(args['parts-dir'])) throw new Error('Required: --parts-dir <existing dir> (the region parts).');
      const extractDate = needDate();
      const regionMap = parseRegionIndex(index);
      const files = new Map(); // region path -> route file
      for (const n of readdirSync(args['parts-dir']).sort()) {
        const m = /^(.+?)\.(trails\.jsonl|osm\.pbf)$/.exec(n);
        if (!m) continue;
        const region = partRegionPath(m[1]);
        const full = path.join(args['parts-dir'], n);
        if (m[2] === 'osm.pbf') { if (!files.has(region)) files.set(region, extractRoutesWithOsmium(full, workDir, spawnSync, m[1])); } else files.set(region, full);
      }
      if (files.size === 0) throw new Error('No usable part in --parts-dir (.trails.jsonl or .osm.pbf).');
      const { byCountry, skipped } = groupPartsByCountry(regionMap, [...files.keys()]);
      for (const s of skipped) console.warn(`Skipped: ${s.region} (${s.reason}: ${s.countries.join(',') || '-'}) - splitting by country is a separate task.`);
      if (byCountry.size === 0) throw new Error('No region could be mapped to a country.');
      const only = args.countries ? new Set(args.countries.split(',')) : null;
      for (const [country, regions] of byCountry) {
        if (only && !only.has(country)) continue;
        report(buildCountry({ country, routeFiles: regions.map((r) => files.get(r)), extractDate, dataDir, outDir, params, allowShrink: args['allow-shrink'] === true }));
        console.log(`  parts: ${regions.join(', ')}`);
      }
    }
  } finally {
    if (!args['work-dir']) rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) { console.error(err.message); process.exit(1); }
}
