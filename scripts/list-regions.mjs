// scripts/list-regions.mjs - prints the regions to download, one per line: "<region path><TAB><pbf URL>".
//
//   node scripts/list-regions.mjs --index work/index-v1.json --group hu-gb
//   node scripts/list-regions.mjs --index work/index-v1.json --regions europe/hungary,europe/austria
//
// Optional (used by the pet-places workflow only; the other workflows keep the plain output):
//   --one-country yes   leave out (and log to stderr) the regions with 0 or >=2 country codes, except those named in the `assign` map of regions.json;
//                       fails if an assigned region's `minus` country is not in the selection
//   --format matrix     print one line of JSON {"include":[{"region","url","part"}]} (a GitHub Actions matrix) instead of the TSV lines
// Groups come from scripts/regions.json. Every region must exist in the Geofabrik index; any problem stops with a non-zero exit code.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRegionIndex, resolveRegionGroup, selectRegions, parseAssignments, regionPartName, REGION_PATH_RE } from './pet-places-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function main() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error(`Bad argument: ${argv[i]}`);
    args[argv[i].slice(2)] = argv[i + 1];
  }
  if (!args.index) throw new Error('Required: --index <index-v1.json>');
  if (Boolean(args.group) === Boolean(args.regions)) throw new Error('Exactly one of --group <name> or --regions <a,b,...> is required.');
  const regionMap = parseRegionIndex(JSON.parse(readFileSync(args.index, 'utf-8')));
  let spec;
  if (args.group) {
    const groups = JSON.parse(readFileSync(path.join(__dirname, 'regions.json'), 'utf-8')).groups;
    spec = groups[args.group];
    if (!spec) throw new Error(`Unknown group: ${args.group} (known: ${Object.keys(groups).join(', ')})`);
  } else {
    const list = args.regions.split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length === 0 || list.some((r) => !REGION_PATH_RE.test(r))) throw new Error('--regions must be a comma-separated list of Geofabrik paths (lowercase letters, digits, hyphens, slashes).');
    spec = { regions: list };
  }
  let regions;
  if (args['one-country'] === 'yes') {
    const cfg = JSON.parse(readFileSync(path.join(__dirname, 'regions.json'), 'utf-8'));
    const sel = selectRegions(regionMap, spec, parseAssignments(cfg.assign));
    for (const s of sel.skipped) console.error(`Skipped: ${s.region} (${s.reason}: ${s.countries.join(',') || '-'})`);
    regions = sel.regions;
  } else regions = resolveRegionGroup(regionMap, spec);
  if (regions.length === 0) throw new Error('The selection is empty.');
  if (args.format === 'matrix') {
    if (regions.length > 256) throw new Error(`${regions.length} regions exceed the GitHub matrix limit of 256.`);
    console.log(JSON.stringify({ include: regions.map((r) => ({ region: r, url: regionMap.get(r).url, part: regionPartName(r) })) }));
    return;
  }
  for (const r of regions) console.log(`${r}\t${regionMap.get(r).url}`);
}

try { main(); } catch (err) { console.error(err.message); process.exit(1); }
