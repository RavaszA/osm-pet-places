// parks/scripts/filter-regions.mjs - keeps, from the "<region path><TAB><pbf URL>" lines of scripts/list-regions.mjs, only the regions the parks
// pipeline can use: a region of exactly one country (or one named in the `assign` map of scripts/regions.json, whose country is then used) that has a city list
// parks/cities/<COUNTRY>.json. The others are reported on stderr.
//
//   node parks/scripts/filter-regions.mjs --index work/index-v1.json --regions-file work/regions-all.tsv [--cities-dir parks/cities] [--only id1,id2] [--format matrix] > work/regions.tsv
//     --only: a partial run: keep only the regions whose country city list contains one of these city ids (every id must be found in a kept region)
//     --format matrix: one line of JSON {"include":[{"region","url","part"}]} (a GitHub Actions matrix) instead of the TSV lines.
//       A country that is one region and has more cities than maxCitiesPerJob (or its maxCitiesPerJobByCountry entry, parks-config.json) becomes several entries with "shard": k, "shards": N (and the shard in "part");
//       the sub-regions of a split parent (scripts/regions.json) and the countries with several regions in the run are not sharded; a partial run (--only) is not sharded.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRegionIndex, parseAssignments, regionCountry, regionPartName } from '../../scripts/pet-places-lib.mjs';
import { buildMatrix, splitParents } from './parks-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @param assign optional Map from parseAssignments; @param hasCity optional (country, onlyIds) => boolean for a partial run */
export function filterRegions(tsv, regionMap, hasCities, assign = new Map(), hasCity = null) {
  const keep = []; const skipped = [];
  for (const line of tsv.split('\n').filter(Boolean)) {
    const [region] = line.split('\t');
    const info = regionMap.get(region);
    if (!info) throw new Error(`Region ${region} is not in the Geofabrik index.`);
    const cc = regionCountry(info, assign.get(region));
    if (cc === null) skipped.push(`${region} (countries: ${info.countries.join(',') || '-'})`);
    else if (!hasCities(cc)) skipped.push(`${region} (no city list for ${cc})`);
    else if (hasCity && !hasCity(cc)) skipped.push(`${region} (none of the requested cities in ${cc})`);
    else keep.push({ line, country: cc });
  }
  return { keep, skipped };
}

function main() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error(`Bad argument: ${argv[i]}`);
    args[argv[i].slice(2)] = argv[i + 1];
  }
  if (!args.index || !args['regions-file']) throw new Error('Required: --index <index-v1.json> --regions-file <tsv>');
  const dir = args['cities-dir'] ?? path.join(__dirname, '..', 'cities');
  const regionsFile = path.join(__dirname, '..', '..', 'scripts', 'regions.json');
  const regionsJson = existsSync(regionsFile) ? JSON.parse(readFileSync(regionsFile, 'utf-8')) : {};
  const assign = parseAssignments(regionsJson.assign ?? {});
  const only = args.only ? args.only.split(',') : null;
  if (only && !/^[a-z0-9-]+(,[a-z0-9-]+)*$/.test(args.only)) throw new Error('--only must be comma-separated city ids: lowercase letters, digits, hyphens.');
  if (args.format !== undefined && args.format !== 'matrix') throw new Error('--format must be "matrix" (or omitted).');
  const cityIds = (cc) => new Set(JSON.parse(readFileSync(path.join(dir, `${cc}.json`), 'utf-8')).map((r) => r[0]));
  const found = new Set();
  const hasCity = only ? (cc) => { const ids = cityIds(cc); const hit = only.filter((id) => ids.has(id)); hit.forEach((id) => found.add(id)); return hit.length > 0; } : null;
  const regionMap = parseRegionIndex(JSON.parse(readFileSync(args.index, 'utf-8')));
  const { keep, skipped } = filterRegions(readFileSync(args['regions-file'], 'utf-8'), regionMap, (cc) => existsSync(path.join(dir, `${cc}.json`)), assign, hasCity);
  for (const s of skipped) console.error(`Not used: ${s}`);
  if (keep.length === 0) throw new Error(only ? 'No region is left: none of the requested cities is in the selected regions.' : 'No region is left: there is no city list for the selected regions.');
  if (only) { const missing = only.filter((id) => !found.has(id)); if (missing.length) throw new Error(`City id(s) not found in the selected regions: ${missing.join(', ')}.`); }
  if (args.format === 'matrix') {
    const { maxCitiesPerJob: maxPerJob, maxCitiesPerJobByCountry: maxPerJobByCountry } = JSON.parse(readFileSync(path.join(__dirname, 'parks-config.json'), 'utf-8'));
    const cityCount = (cc) => JSON.parse(readFileSync(path.join(dir, `${cc}.json`), 'utf-8')).length;
    const matrix = buildMatrix(keep, { cityCount: only ? () => 0 : cityCount, maxPerJob, maxPerJobByCountry, splitParentList: splitParents(regionsJson), partName: regionPartName });
    if (matrix.include.length > 256) throw new Error(`${matrix.include.length} jobs (regions and shards) exceed the GitHub matrix limit of 256.`);
    console.log(JSON.stringify(matrix));
    return;
  }
  for (const k of keep) console.log(k.line);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) { console.error(err.message); process.exit(1); }
}
