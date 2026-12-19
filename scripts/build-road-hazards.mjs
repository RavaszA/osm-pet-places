// scripts/build-road-hazards.mjs - extracts motorways, motorroads and the pedestrian bridges / underpasses next to them from OpenStreetMap data.
// Offline: no database, no network (downloading the .pbf is a separate step). Three modes (exactly one):
//
//  1) COUNTRY: one country from one or more inputs (--pbf and --geojsonseq are repeatable; a way that appears twice on a border is kept once, by `ref`)
//     node scripts/build-road-hazards.mjs --country HU --pbf hungary-latest.osm.pbf --extract-date 2026-12-19
//     node scripts/build-road-hazards.mjs --country HU --geojsonseq filtered.geojsonseq --extract-date 2026-12-19      (already filtered/exported input)
//  2) REGION PART: filters and exports one downloaded Geofabrik region into --parts-dir (the large .pbf can be deleted afterwards)
//     node scripts/build-road-hazards.mjs --region europe/hungary --pbf hungary-latest.osm.pbf --parts-dir work/parts
//  3) MERGE: the parts in --parts-dir (europe__hungary.geojsonseq or .osm.pbf) are merged per country using the Geofabrik index-v1.json
//     node scripts/build-road-hazards.mjs --index index-v1.json --parts-dir work/parts --extract-date 2026-12-19 [--countries HU,GB]
//     (a region covering several countries is skipped and reported; a country file may not shrink to less than half without --allow-shrink:
//      all parts of one country must be processed in ONE run)
//        [--data-dir <dir>] [--out-dir <dir>] [--work-dir <dir>] [--simplify-tolerance-m <n>] [--max-vertices <n>] [--crossing-keep-buffer-m <n>]
//   (defaults: data/road-hazards, out/road-hazards; the numeric values come from scripts/road-hazards-config.json; intermediate files go under --work-dir (default: the system temp dir) and are removed at the end)
//
// With --pbf the `osmium` command (osmium-tool) is needed: tags-filter -> export -f geojsonseq -u type_id. If it is missing, the script stops with the exact command.
// Output (deterministic): data/road-hazards/<COUNTRY>.json and out/road-hazards/<COUNTRY>.html (a spot-check map). Raw .pbf files and intermediate files are never committed.
// Data: (c) OpenStreetMap contributors, ODbL - the output is a derived database.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, readdirSync, copyFileSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLinesOf, parseRegionIndex, groupPartsByCountry, partRegionPath, regionPartName, REGION_PATH_RE, ODBL_NOTICE } from './pet-places-lib.mjs';
import { buildHazards, renderRoadHazardFile, nextHazardVersion, OSMIUM_FILTER_STEPS, validateRoadHazardFile, ROAD_HAZARD_KINDS } from './road-hazards-lib.mjs';
import { renderRoadHazardsHtml } from './road-hazards-html.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');

const REPEATABLE = new Set(['pbf', 'geojsonseq']);
const FLAGS = new Set(['allow-shrink']);
const KNOWN = new Set(['country', 'region', 'index', 'pbf', 'geojsonseq', 'parts-dir', 'extract-date', 'data-dir', 'out-dir', 'work-dir', 'countries', 'simplify-tolerance-m', 'max-vertices', 'crossing-keep-buffer-m', ...FLAGS]);

/** @returns {Record<string, string | string[]>} --pbf and --geojsonseq are arrays (repeatable), the rest are strings; --allow-shrink is a flag without a value */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unknown argument: ${a}`);
    const k = a.slice(2);
    if (!KNOWN.has(k)) throw new Error(`Unknown option: ${a}`);
    if (FLAGS.has(k)) { out[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`The value of --${k} is missing.`);
    if (REPEATABLE.has(k)) (out[k] ??= []).push(v); else out[k] = v;
  }
  return out;
}

/** The osmium calls for one input: the filter steps (OSMIUM_FILTER_STEPS), then the two filtered files to export (motorway / motorroad candidates, crossing candidates). */
export function osmiumCommands(pbf, workDir, name) {
  const f = (step) => path.join(workDir, `${name}.${step}.osm.pbf`);
  const cmds = OSMIUM_FILTER_STEPS.map((s) => ['osmium', ['tags-filter', s.input === 'source' ? pbf : f(s.input), ...s.expressions, '-o', f(s.name), '--overwrite']]);
  const seqOf = (step) => path.join(workDir, `${name}.${step}.geojsonseq`);
  for (const step of ['hazards', 'crossings']) {
    cmds.push(['osmium', ['export', f(step), '-f', 'geojsonseq', '--geometry-types=linestring', '-u', 'type_id', '-o', seqOf(step), '--overwrite']]);
  }
  return cmds;
}

/** Exports one input into a single geojsonseq file (the two exports concatenated); the filtered .pbf files are deleted right after the export (disk space). */
export function exportWithOsmium(pbf, workDir, run = spawnSync, name = 'filtered') {
  const f = (step) => path.join(workDir, `${name}.${step}.osm.pbf`);
  const seqOf = (step) => path.join(workDir, `${name}.${step}.geojsonseq`);
  for (const [cmd, args] of osmiumCommands(pbf, workDir, name)) {
    const r = run(cmd, args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error?.code === 'ENOENT') {
      throw new Error(`osmium was not found. Install: apt-get install -y osmium-tool (Debian/Ubuntu), then run: ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    }
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`osmium failed (${cmd} ${args[0]}, exit code ${r.status}): ${String(r.stderr ?? '').trim()}`);
  }
  for (const s of OSMIUM_FILTER_STEPS) rmSync(f(s.name), { force: true });
  const dest = path.join(workDir, `${name}.geojsonseq`);
  copyFileSync(seqOf('hazards'), dest);
  appendFileSync(dest, readFileSync(seqOf('crossings')));
  rmSync(seqOf('hazards'), { force: true }); rmSync(seqOf('crossings'), { force: true });
  return dest;
}

const bytes = (t) => Buffer.byteLength(t);

/** Builds one country's file and spot-check map from the given geojsonseq files (in the given order; one ref once). @returns { file, text, stats, dataFile } */
export function buildCountry({ country, seqFiles, extractDate, dataDir, outDir, params, allowShrink = true }) {
  const { lines, stats } = buildHazards(readLinesOf(seqFiles), params);
  const dataFile = path.join(dataDir, `${country}.json`);
  const existing = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf-8')) : null;
  if (!allowShrink && existing && existing.lines.length > 0 && lines.length * 2 < existing.lines.length) {
    throw new Error(`${country}: the new file (${lines.length} lines) is less than half of the existing one (${existing.lines.length}) - the input is probably incomplete (all parts of a country must be processed in ONE run). If the shrink is intended: --allow-shrink.`);
  }
  const file = { version: nextHazardVersion(existing, lines), country, extractDate, lines };
  const text = renderRoadHazardFile(file);
  validateRoadHazardFile(JSON.parse(text), country, { kinds: ROAD_HAZARD_KINDS, maxVertices: params.maxVertices });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(dataFile, text);
  writeFileSync(path.join(outDir, `${country}.html`), renderRoadHazardsHtml({ country, countryName: countryDisplayName(country), lines, byKind: stats.byKind, extractDate }));
  return { file, text, stats, dataFile };
}

function countryDisplayName(cc) {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(cc) ?? cc; } catch { return cc; }
}

function report({ file, text, stats, dataFile }) {
  console.log(`${file.country}: ${stats.kept} ways, ${stats.pieces} lines (${stats.lines} input lines, skipped ${stats.skipped}, bad ${stats.bad}, duplicates ${stats.duplicates}, degenerate ${stats.degenerate}, far crossings ${stats.crossingsFar}).`);
  for (const [k, n] of Object.entries(stats.byKind)) console.log(`  ${k}: ${n}`);
  console.log(`File: ${path.relative(process.cwd(), dataFile)} (${(bytes(text) / 1e6).toFixed(2)} MB, version ${file.version}). ${ODBL_NOTICE}`);
  if (bytes(text) > 25e6) console.warn('WARNING: the file is over 25 MB - consider a larger tolerance or fewer crossings before committing.');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const modes = ['country', 'region', 'index'].filter((m) => args[m] !== undefined);
  if (modes.length === 0) throw new Error('One mode is required: --country <TWO-LETTER CODE> (e.g. HU), --region <path> or --index <index-v1.json>.');
  if (modes.length > 1) throw new Error(`Exactly one mode is required (--country, --region, --index), got: ${modes.map((m) => `--${m}`).join(', ')}.`);
  const mode = modes[0];
  const cfg = JSON.parse(readFileSync(path.join(__dirname, 'road-hazards-config.json'), 'utf-8'));
  const num = (flag, dflt) => (args[flag] === undefined ? dflt : Number(args[flag]));
  const params = {
    simplifyToleranceM: num('simplify-tolerance-m', cfg.simplifyToleranceM),
    maxVertices: num('max-vertices', cfg.maxVertices),
    crossingKeepBufferM: num('crossing-keep-buffer-m', cfg.crossingKeepBufferM),
  };
  if (!(params.simplifyToleranceM > 0) || !(params.crossingKeepBufferM > 0) || !Number.isInteger(params.maxVertices) || params.maxVertices < 2) {
    throw new Error('Invalid parameter: simplifyToleranceM and crossingKeepBufferM must be positive numbers, maxVertices an integer of at least 2.');
  }
  const dataDir = args['data-dir'] ?? path.join(ROOT_DIR, 'data', 'road-hazards');
  const outDir = args['out-dir'] ?? path.join(ROOT_DIR, 'out', 'road-hazards');
  const needDate = () => {
    if (!args['extract-date'] || !/^\d{4}-\d{2}-\d{2}$/.test(args['extract-date'])) throw new Error('Required: --extract-date YYYY-MM-DD (the extract date; keeps the output deterministic).');
    return args['extract-date'];
  };

  const workDir = args['work-dir'] ? args['work-dir'] : mkdtempSync(path.join(tmpdir(), 'road-hazards-'));
  mkdirSync(workDir, { recursive: true });
  try {
    if (mode === 'country') {
      const country = args.country;
      if (!/^[A-Z]{2}$/.test(country)) throw new Error('Required: --country <TWO-LETTER CODE> (e.g. HU).');
      const pbfs = args.pbf ?? []; const seqs = args.geojsonseq ?? [];
      if (pbfs.length + seqs.length === 0) throw new Error('At least one input is required: --pbf <file.osm.pbf> and/or --geojsonseq <file> (both repeatable).');
      const extractDate = needDate();
      const seqFiles = [];
      pbfs.forEach((f, i) => {
        if (!existsSync(f)) throw new Error(`The input file does not exist: ${f}`);
        seqFiles.push(exportWithOsmium(f, workDir, spawnSync, `part-${i}`));
      });
      for (const f of seqs) { if (!existsSync(f)) throw new Error(`The input file does not exist: ${f}`); seqFiles.push(f); }
      report(buildCountry({ country, seqFiles, extractDate, dataDir, outDir, params }));
    } else if (mode === 'region') {
      const region = args.region;
      if (!REGION_PATH_RE.test(region)) throw new Error('--region must be a Geofabrik path (e.g. europe/hungary): lowercase letters, digits, hyphens, slashes.');
      const pbfs = args.pbf ?? [];
      if (pbfs.length !== 1 || (args.geojsonseq ?? []).length) throw new Error('--region needs exactly one --pbf (and --parts-dir).');
      if (!args['parts-dir']) throw new Error('Required: --parts-dir <dir> (where the region parts go).');
      if (!existsSync(pbfs[0])) throw new Error(`The input file does not exist: ${pbfs[0]}`);
      const seq = exportWithOsmium(pbfs[0], workDir, spawnSync, 'region');
      mkdirSync(args['parts-dir'], { recursive: true });
      const dest = path.join(args['parts-dir'], `${regionPartName(region)}.geojsonseq`);
      copyFileSync(seq, dest);
      console.log(`${region}: extract ready (${dest}).`);
    } else {
      const index = JSON.parse(readFileSync(args.index, 'utf-8'));
      if (!args['parts-dir'] || !existsSync(args['parts-dir'])) throw new Error('Required: --parts-dir <existing dir> (the region parts).');
      const extractDate = needDate();
      const regionMap = parseRegionIndex(index);
      const files = new Map(); // region path -> geojsonseq file
      for (const n of readdirSync(args['parts-dir']).sort()) {
        const m = /^(.+?)\.(geojsonseq|osm\.pbf)$/.exec(n);
        if (!m) continue;
        const region = partRegionPath(m[1]);
        const full = path.join(args['parts-dir'], n);
        if (m[2] === 'osm.pbf') { if (!files.has(region)) files.set(region, exportWithOsmium(full, workDir, spawnSync, m[1])); } else files.set(region, full);
      }
      if (files.size === 0) throw new Error('There is no processable part (.geojsonseq or .osm.pbf) in --parts-dir.');
      const { byCountry, skipped } = groupPartsByCountry(regionMap, [...files.keys()]);
      for (const s of skipped) console.warn(`Skipped: ${s.region} (${s.reason}: ${s.countries.join(',') || '-'}) - splitting it by country is a separate task.`);
      if (byCountry.size === 0) throw new Error('Not a single region could be mapped to a country.');
      const only = args.countries ? new Set(args.countries.split(',')) : null;
      for (const [country, regions] of byCountry) {
        if (only && !only.has(country)) continue;
        report(buildCountry({ country, seqFiles: regions.map((r) => files.get(r)), extractDate, dataDir, outDir, params, allowShrink: args['allow-shrink'] === true }));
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
