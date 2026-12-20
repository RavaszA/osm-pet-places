// scripts/build-pet-places.mjs - extracts pet-related places (vets, dog parks, drinking water, ...) from OpenStreetMap data.
// Offline: no database, no network (downloading the .pbf is a separate step). Three modes (exactly one):
//
//  1) COUNTRY: one country from one or more inputs (--pbf and --geojsonseq are repeatable; an element that appears twice on a border is kept once, by `ref`)
//     node scripts/build-pet-places.mjs --country HU --pbf hungary-latest.osm.pbf --extract-date 2026-12-18
//     node scripts/build-pet-places.mjs --country US --pbf alabama.osm.pbf --pbf alaska.osm.pbf --extract-date 2026-12-18
//     node scripts/build-pet-places.mjs --country HU --geojsonseq filtered.geojsonseq --extract-date 2026-12-18      (already filtered/exported input)
//  2) REGION PART: filters and exports one downloaded Geofabrik region into --parts-dir (the large .pbf can be deleted afterwards)
//     node scripts/build-pet-places.mjs --region europe/hungary --pbf hungary-latest.osm.pbf --parts-dir work/parts
//  3) MERGE: the parts in --parts-dir (europe__hungary.geojsonseq or .osm.pbf) are merged per country using the Geofabrik index-v1.json
//     node scripts/build-pet-places.mjs --index index-v1.json --parts-dir work/parts --extract-date 2026-12-18 [--countries HU,GB]
//     (a region covering several countries is skipped and reported, unless scripts/regions.json `assign` attributes it to one country minus another's places; a country file may not shrink to less than half without --allow-shrink:
//      all parts of one country must be processed in ONE run)
//        [--data-dir <dir>] [--out-dir <dir>] [--exclude-file <json>] [--work-dir <dir>] [--max-name-length <n>]
//   (defaults: data, out, scripts/pet-places-exclude.json; intermediate files go under --work-dir (default: the system temp dir) and are removed at the end)
//
// With --pbf the `osmium` command (osmium-tool) is needed: tags-filter -> export -f geojsonseq -u type_id. If it is missing, the script stops with the exact command.
// Output (deterministic): data/<COUNTRY>.json and out/<COUNTRY>.html (a spot-check map). Raw .pbf files and intermediate files are never committed.
// Data: (c) OpenStreetMap contributors, ODbL - the output is a derived database.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, readdirSync, copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPlaces, parseExcludeList, renderCountryFile, nextVersion, readLinesOf, parseRegionIndex, groupPartsByCountry, parseAssignments, partRegionPath, regionPartName,
  REGION_PATH_RE, OSMIUM_FILTERS, ODBL_NOTICE, PET_PLACE_CATEGORIES, DEFAULT_MAX_NAME_LENGTH, validatePetPlaceFile,
} from './pet-places-lib.mjs';
import { renderPetPlacesHtml } from './pet-places-html.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');

const REPEATABLE = new Set(['pbf', 'geojsonseq']);
const FLAGS = new Set(['allow-shrink']);

/** @returns {Record<string, string | string[]>} --pbf and --geojsonseq are arrays (repeatable), the rest are strings; --allow-shrink is a flag without a value */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unknown argument: ${a}`);
    const k = a.slice(2);
    if (FLAGS.has(k)) { out[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`The value of --${k} is missing.`);
    if (REPEATABLE.has(k)) (out[k] ??= []).push(v); else out[k] = v;
  }
  return out;
}

/** The osmium calls (with an injectable runner for tests). */
export function osmiumCommands(pbf, filteredPbf, geojsonseq) {
  return [
    ['osmium', ['tags-filter', pbf, ...OSMIUM_FILTERS, '-o', filteredPbf, '--overwrite']],
    ['osmium', ['export', filteredPbf, '-f', 'geojsonseq', '--geometry-types=point,polygon', '-u', 'type_id', '-o', geojsonseq, '--overwrite']],
  ];
}

/** `name` names the intermediate files (unique per input). The filtered .pbf is deleted right after the export (disk space). */
export function exportWithOsmium(pbf, workDir, run = spawnSync, name = 'filtered') {
  const filtered = path.join(workDir, `${name}.osm.pbf`);
  const seq = path.join(workDir, `${name}.geojsonseq`);
  for (const [cmd, args] of osmiumCommands(pbf, filtered, seq)) {
    const r = run(cmd, args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error?.code === 'ENOENT') {
      throw new Error(`osmium was not found. Install: apt-get install -y osmium-tool (Debian/Ubuntu), then run: ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
    }
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`osmium failed (${cmd} ${args[0]}, exit code ${r.status}): ${String(r.stderr ?? '').trim()}`);
  }
  rmSync(filtered, { force: true });
  return seq;
}

const bytes = (t) => Buffer.byteLength(t);

/** Builds one country's file and spot-check map from the given geojsonseq files (in the given order; one ref once). @returns { file, text, stats, dataFile } */
export function buildCountry({ country, seqFiles, extractDate, dataDir, outDir, excludeRefs, maxNameLength, allowShrink = true, minusSeqFiles = [] }) {
  if (minusSeqFiles.length) { // places that are already in another country's parts (assign.minus) are left out
    const minusRefs = buildPlaces(readLinesOf(minusSeqFiles), { maxNameLength, excludeRefs }).places.map((p) => p[0]);
    excludeRefs = new Set([...excludeRefs, ...minusRefs]);
  }
  const { places, stats } = buildPlaces(readLinesOf(seqFiles), { maxNameLength, excludeRefs });
  const dataFile = path.join(dataDir, `${country}.json`);
  const existing = existsSync(dataFile) ? JSON.parse(readFileSync(dataFile, 'utf-8')) : null;
  if (!allowShrink && existing && existing.places.length > 0 && places.length * 2 < existing.places.length) {
    throw new Error(`${country}: the new file (${places.length} places) is less than half of the existing one (${existing.places.length}) - the input is probably incomplete (all parts of a country must be processed in ONE run). If the shrink is intended: --allow-shrink.`);
  }
  const file = { version: nextVersion(existing, places), country, extractDate, places };
  const text = renderCountryFile(file);
  validatePetPlaceFile(JSON.parse(text), country, { categories: PET_PLACE_CATEGORIES, maxNameLength });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(dataFile, text);
  writeFileSync(path.join(outDir, `${country}.html`), renderPetPlacesHtml({ country, countryName: countryDisplayName(country), places, byCategory: stats.byCategory, extractDate }));
  return { file, text, stats, dataFile };
}

function countryDisplayName(cc) {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(cc) ?? cc; } catch { return cc; }
}

function report({ file, text, stats, dataFile }) {
  console.log(`${file.country}: ${stats.kept} places (${stats.lines} input lines, skipped ${stats.skipped}, bad ${stats.bad}, duplicates ${stats.duplicates}).`);
  for (const [c, n] of Object.entries(stats.byCategory)) console.log(`  ${c}: ${n}`);
  console.log(`File: ${path.relative(process.cwd(), dataFile)} (${(bytes(text) / 1e6).toFixed(2)} MB, version ${file.version}). ${ODBL_NOTICE}`);
  if (bytes(text) > 25e6) console.warn('WARNING: the file is over 25 MB - consider narrowing the categories before committing.');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const modes = ['country', 'region', 'index'].filter((m) => args[m] !== undefined);
  if (modes.length === 0) throw new Error('One mode is required: --country <TWO-LETTER CODE> (e.g. HU), --region <path> or --index <index-v1.json>.');
  if (modes.length > 1) throw new Error(`Exactly one mode is required (--country, --region, --index), got: ${modes.map((m) => `--${m}`).join(', ')}.`);
  const mode = modes[0];
  const maxNameLength = args['max-name-length'] ? Number(args['max-name-length']) : DEFAULT_MAX_NAME_LENGTH;
  const dataDir = args['data-dir'] ?? path.join(ROOT_DIR, 'data');
  const outDir = args['out-dir'] ?? path.join(ROOT_DIR, 'out');
  const excludeFile = args['exclude-file'] ?? path.join(__dirname, 'pet-places-exclude.json');
  const excludeRefs = existsSync(excludeFile) ? parseExcludeList(JSON.parse(readFileSync(excludeFile, 'utf-8'))) : new Set();
  const needDate = () => {
    if (!args['extract-date'] || !/^\d{4}-\d{2}-\d{2}$/.test(args['extract-date'])) throw new Error('Required: --extract-date YYYY-MM-DD (the extract date; keeps the output deterministic).');
    return args['extract-date'];
  };

  const workDir = args['work-dir'] ? args['work-dir'] : mkdtempSync(path.join(tmpdir(), 'pet-places-'));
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
      report(buildCountry({ country, seqFiles, extractDate, dataDir, outDir, excludeRefs, maxNameLength }));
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
      const regionsFile = path.join(__dirname, 'regions.json');
      const assign = parseAssignments(existsSync(regionsFile) ? JSON.parse(readFileSync(regionsFile, 'utf-8')).assign : {});
      const { byCountry, skipped, minus } = groupPartsByCountry(regionMap, [...files.keys()], assign);
      for (const s of skipped) console.warn(`Skipped: ${s.region} (${s.reason}: ${s.countries.join(',') || '-'}) - splitting it by country is a separate task.`);
      if (byCountry.size === 0) throw new Error('Not a single region could be mapped to a country.');
      const only = args.countries ? new Set(args.countries.split(',')) : null;
      for (const [country, regions] of byCountry) {
        if (only && !only.has(country)) continue;
        const minusCountries = [...new Set(regions.filter((r) => minus.has(r)).map((r) => minus.get(r)))];
        const minusSeqFiles = minusCountries.flatMap((m) => byCountry.get(m).filter((r) => !minus.has(r)).map((r) => files.get(r)));
        report(buildCountry({ country, seqFiles: regions.map((r) => files.get(r)), minusSeqFiles, extractDate, dataDir, outDir, excludeRefs, maxNameLength, allowShrink: args['allow-shrink'] === true }));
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
