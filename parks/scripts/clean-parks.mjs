// parks/scripts/clean-parks.mjs - applies the cleaning of the merge step (the exclusion list, one circle per centre within a city) to the EXISTING data files,
// without a download or a database. A country is rewritten (data file and spot-check page) only if a circle was removed, and then its `version` is one higher.
// The data files carry no free-distance figure, so the list of a rebuilt page holds the smallest circles only.
//   node parks/scripts/clean-parks.mjs [--data-dir parks/data] [--out-dir parks/out] [--cities-dir parks/cities] [--exclude-file scripts/parks-exclude.json]
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanParks, nextVersion, parseCityList, readParkExcludeFile, renderCountryFile, unknownExcludeRefs } from './parks-lib.mjs';
import { renderCountryPage } from './parks-html.mjs';

const PARKS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPTIONS = ['data-dir', 'out-dir', 'cities-dir', 'exclude-file'];

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !OPTIONS.includes(k)) throw new Error(`Unknown argument: ${argv[i]}`);
    if (argv[i + 1] === undefined) throw new Error(`The value of --${k} is missing.`);
    args[k] = argv[i + 1];
  }
  const dataDir = args['data-dir'] ?? path.join(PARKS_DIR, 'data');
  const outDir = args['out-dir'] ?? path.join(PARKS_DIR, 'out');
  const citiesDir = args['cities-dir'] ?? path.join(PARKS_DIR, 'cities');
  const excludeRefs = readParkExcludeFile(args['exclude-file'] ?? path.join(PARKS_DIR, '..', 'scripts', 'parks-exclude.json'));
  const removedRefs = new Set();
  const total = { countries: 0, changed: 0, before: 0, after: 0, excluded: 0, sameCenter: 0 };
  const count = (byCity) => Object.values(byCity).reduce((n, l) => n + l.length, 0);
  for (const name of readdirSync(dataDir).filter((f) => f.endsWith('.json')).sort()) {
    const country = name.slice(0, -5);
    const data = JSON.parse(readFileSync(path.join(dataDir, name), 'utf-8'));
    const cleaned = cleanParks(data.cities, excludeRefs);
    const before = count(data.cities), after = count(cleaned.byCity);
    total.countries++; total.before += before; total.after += after; total.excluded += cleaned.excluded; total.sameCenter += cleaned.sameCenter;
    for (const ref of cleaned.removedRefs) removedRefs.add(ref);
    console.log(`${country}: ${before} -> ${after} circles${before === after ? ' (unchanged)' : ` (excluded ${cleaned.excluded}, same centre ${cleaned.sameCenter})`}`);
    if (before === after) continue;
    total.changed++;
    const cities = parseCityList(JSON.parse(readFileSync(path.join(citiesDir, name), 'utf-8')));
    const spotInput = [...cities].sort((a, b) => (a.id < b.id ? -1 : 1))
      .flatMap((c) => (cleaned.byCity[c.id] ?? []).map((x) => ({ cityId: c.id, name: x.name, ref: x.ref, radiusM: x.radiusM, clearanceM: null })));
    const { html } = renderCountryPage({ country, cities, byCity: cleaned.byCity, spotInput, circles: after });
    writeFileSync(path.join(dataDir, name), renderCountryFile({ ...data, version: nextVersion(data, cleaned.byCity), cities: cleaned.byCity }));
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, `${country}.html`), html);
  }
  console.log(`Total: ${total.before} -> ${total.after} circles in ${total.countries} countries, ${total.changed} changed (excluded ${total.excluded}, same centre ${total.sameCenter}).`);
  for (const ref of unknownExcludeRefs(excludeRefs, dataDir, removedRefs)) console.warn(`WARNING: excluded ref ${ref} was not found (a wrong identifier, or already removed).`);
}

try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
