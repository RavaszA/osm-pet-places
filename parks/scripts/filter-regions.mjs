// parks/scripts/filter-regions.mjs - keeps, from the "<region path><TAB><pbf URL>" lines of scripts/list-regions.mjs, only the regions the parks
// pipeline can use: a region of exactly one country that has a city list parks/cities/<COUNTRY>.json. The others are reported on stderr.
//
//   node parks/scripts/filter-regions.mjs --index work/index-v1.json --regions-file work/regions-all.tsv [--cities-dir parks/cities] > work/regions.tsv
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRegionIndex } from '../../scripts/pet-places-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function filterRegions(tsv, regionMap, hasCities) {
  const keep = []; const skipped = [];
  for (const line of tsv.split('\n').filter(Boolean)) {
    const [region] = line.split('\t');
    const info = regionMap.get(region);
    if (!info) throw new Error(`Region ${region} is not in the Geofabrik index.`);
    if (info.countries.length !== 1) skipped.push(`${region} (countries: ${info.countries.join(',') || '-'})`);
    else if (!hasCities(info.countries[0])) skipped.push(`${region} (no city list for ${info.countries[0]})`);
    else keep.push(line);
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
  const { keep, skipped } = filterRegions(readFileSync(args['regions-file'], 'utf-8'), parseRegionIndex(JSON.parse(readFileSync(args.index, 'utf-8'))), (cc) => existsSync(path.join(dir, `${cc}.json`)));
  for (const s of skipped) console.error(`Not used: ${s}`);
  if (keep.length === 0) throw new Error('No region is left: there is no city list for the selected regions.');
  for (const l of keep) console.log(l);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) { console.error(err.message); process.exit(1); }
}
