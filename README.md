# osm-pet-places

Extracts pet-related places from [OpenStreetMap](https://www.openstreetmap.org) data
(country by country) and stores them as small JSON files:

| Category | OSM tags |
|---|---|
| `dog_park` | `leisure=dog_park` |
| `vet` | `amenity=veterinary` |
| `pet_shop` | `shop=pet` |
| `grooming` | `shop=pet_grooming` |
| `shelter` | `amenity=animal_shelter` |
| `dog_friendly` | cafe / restaurant / bar / pub / fast food / ice cream / biergarten / any shop with `dog=yes` or `dog=leashed` |
| `water` | `amenity=drinking_water` |
| `dog_waste` | `amenity=waste_basket` with `waste=dog_excrement`, or `vending=excrement_bags` |

Elements with `access=private` or `access=no` are left out. When several rules match, the first one in the
table wins. Areas and lines are reduced to one representative point.

## Output

- `data/<COUNTRY>.json` - one file per ISO 3166-1 alpha-2 country code, one place per line:
  `[ref, category, name | null, lon, lat]` (`ref` is `n123` / `w456` / `r789`, coordinates have 6 decimals).
  The output is deterministic and sorted by `ref`; `version` only increases when the places change.
- `out/<COUNTRY>.html` - a standalone spot-check map (Leaflet + OpenStreetMap tiles).

## How to run (3 steps)

1. Open the **Actions** tab, choose **pet-places**, click **Run workflow**.
2. Pick a group: `hu-gb`, `europe`, `americas`, `rest`, or `custom` with a comma-separated list of
   [Geofabrik](https://download.geofabrik.de) paths (for example `europe/hungary,europe/austria`).
3. Wait for the run to finish; it commits the new files in `data/` and `out/` to the default branch.

Notes:

- The run has three jobs. `plan` downloads the Geofabrik index and turns the selection into a job matrix, one entry per region.
  `build` runs one job per region (download, filter with [osmium-tool](https://osmcode.org/osmium-tool/), upload the small
  filtered part as an artifact; the large `.pbf` never leaves that job), **at most 4 jobs at a time** (`max-parallel: 4`, to be
  gentle with the Geofabrik servers). `merge` downloads all parts, merges them per country and commits `data/` and `out/`.
- `merge` runs its work **only if every `build` job succeeded** (or, if any failed, it commits nothing and lists the failed
  regions in the log), so a country is never written from an incomplete set of parts. Re-run the failed jobs or the whole run.
- Only the countries that appear in the run are rewritten; the other `data/<COUNTRY>.json` files stay as they are.
  The extractor refuses to overwrite a country file with less than half of its previous places unless `--allow-shrink` is given.
- Region selection: a region whose Geofabrik index entry has no country code or several of them (for example `europe/alps`,
  `europe/dach`, `europe/britain-and-ireland`, `europe/guernsey-jersey`) cannot be merged by country; it is left out before
  the matrix is built and logged in the `plan` job as `Skipped: ...`. The `europe` group also lists the overlapping super-regions
  by name in `scripts/regions.json` (`skip`) and leaves out `europe/great-britain` (covered by `europe/united-kingdom`).
- `scripts/regions.json` has an `assign` map for multi-country regions that should still be used:
  `europe/ireland-and-northern-ireland` is attributed to `IE`, minus every place that is also in the `GB` parts
  (Northern Ireland is already in the United Kingdom extract). If the `GB` parts are not in the same run, `plan`/`merge` stop with an error.
  `europe/kosovo` (`XK`) and `europe/isle-of-man` (`IM`) have no country code in the index; they are attributed without a `minus`
  (nothing is subtracted, no other extract overlaps them). The `parks` workflow uses the same map.
- The `europe` group is about 45 regions (about 30 GB of `.pbf` in total, the largest single files are a few GB). With 4 parallel jobs the
  wall-clock time is roughly 1-1.5 hours; every `build` job has a 120 minute limit.
- Runs are manual; there is no schedule. Tests: `node --test test/*.mjs`.

## Run locally

Requires Node.js 22+ and `osmium` (`apt-get install -y osmium-tool`).

```sh
# one country from one or more extracts
node scripts/build-pet-places.mjs --country HU --pbf hungary-latest.osm.pbf --extract-date 2026-12-18

# several parts of one country
node scripts/build-pet-places.mjs --country US --pbf alabama.osm.pbf --pbf alaska.osm.pbf --extract-date 2026-12-18
```

`--pbf` and `--geojsonseq` can be repeated; an element appearing in two inputs is kept once, by `ref`.
The files `scripts/build-pet-places.mjs`, `scripts/pet-places-lib.mjs` and `scripts/pet-places-html.mjs`
are self-contained (no dependencies). Wrong places found in the spot-check map can be added to
`scripts/pet-places-exclude.json` by their `ref`.

## Places per country

| Country | Places | Extract date |
|---|---|---|
| _(none yet - run the workflow)_ | | |

## Road hazards (motorways, motorroads, pedestrian crossings)

A second dataset, built by the **road-hazards** workflow and `scripts/build-road-hazards.mjs`, lists the roads that are
not meant to be walked along, plus the pedestrian bridges and underpasses next to them.

| Kind | OSM tags |
|---|---|
| `motorway` | `highway=motorway` or `motorway_link` |
| `motorroad` | `highway=trunk`, `trunk_link` or `primary` with `motorroad=yes`; also `trunk` / `trunk_link` with `foot=no` |
| `crossing` | `highway=footway`, `path`, `steps`, `pedestrian` or `cycleway` (without `foot=no`) on a `bridge` or in a `tunnel`, within a configurable distance of a motorway / motorroad line |

Sections of motorways and motorroads that are themselves `bridge=*` or `tunnel=*` (other than `no`) are left out:
a pedestrian walks on the ground below a viaduct or above a tunnel. Roads under construction or only proposed are never included.

- `data/road-hazards/<COUNTRY>.json` - one file per ISO 3166-1 alpha-2 country code:
  `{ "version", "country", "extractDate", "source", "lines": [[ref, kind, [[lon, lat], ...]], ...] }`, one line per row.
  `ref` is `w123` for an OSM way; a way with more points than `maxVertices` is split into pieces `w123#1`, `w123#2`, ... that share an end point.
  Coordinates have 6 decimals. The lines are simplified (Douglas-Peucker, `simplifyToleranceM`) and sorted by `ref`; the output is deterministic.
- `out/road-hazards/<COUNTRY>.html` - a standalone spot-check map (hazard lines red / orange, crossings green).
- The numeric settings are in `scripts/road-hazards-config.json` and can be overridden on the command line
  (`--simplify-tolerance-m`, `--max-vertices`, `--crossing-keep-buffer-m`).

How to run: **Actions** -> **road-hazards** -> **Run workflow**, pick a group (same groups as for the pet places), wait for the commit.
The workflow is independent of `pet-places` (its own download and its own output folders). Locally:

```sh
node scripts/build-road-hazards.mjs --country HU --pbf hungary-latest.osm.pbf --extract-date 2026-12-19
```

`--pbf` and `--geojsonseq` can be repeated; a way appearing in two inputs is kept once, by `ref`. The same rules about processing all parts of a
country in one run, multi-country regions and `--allow-shrink` apply as for the pet places. The files `scripts/build-road-hazards.mjs`,
`scripts/road-hazards-lib.mjs` and `scripts/road-hazards-html.mjs` use only `scripts/pet-places-lib.mjs` besides Node.js built-ins.

### Road hazards per country

| Country | Lines | Extract date |
|---|---|---|
| _(none yet - run the workflow)_ | | |

## License

The data is © OpenStreetMap contributors, available under the
[ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) (see `LICENSE-DATA.md`).
The scripts are MIT licensed (see `LICENSE`).

## Parks: free circles in green areas

For every city of a country (the lists are in `parks/cities/<COUNTRY>.json`) the `parks` workflow finds the largest circles that fit inside
public green areas, away from roads, water, railways, schools, playgrounds, forests and private land.

| Input | OSM tags |
|---|---|
| Green areas | `leisure=park`, `garden`, `recreation_ground`, `common`, `nature_reserve`, `dog_park`; `landuse=recreation_ground`, `village_green`, `grass`, `meadow` (not with `access=private` / `no`) |
| Excluded features | `natural=water`; `natural=wetland`; the sea (water polygons, see below); `natural=coastline`; any `waterway`; `highway` except `footway`, `path`, `cycleway`, `pedestrian`, `track`; any `railway`; `amenity=school` / `kindergarten`; `leisure=playground`; `landuse=forest`, `natural=wood`; anything with `access=private` / `no` |

Roads, railways and waterways count as lines (a closed ring road is a ring, not a filled area); water, forests, schools and the like count as areas.

**Sea.** OSM has no area for the sea, only the coastline, and a regional extract holds only its own part of it. The sea therefore comes from the world-wide
[water polygons](https://osmdata.openstreetmap.de/data/water-polygons.html) (`water-polygons-split-4326.zip`, made from the OSM coastline, © OpenStreetMap contributors, ODbL).
The `plan` job downloads them once per run; each build job loads the part near its cities (`--sea`) and stops if the file is missing or unreadable. The sea is excluded and buffered like any water,
and the coastline of the extract is excluded as a line.

Excluding features are cut to the loaded box before they are buffered, so a huge lake or reserve costs no more than its part near the city. Every excluding feature is buffered by `exclusionBufferM`; the circle is the maximum inscribed circle of what is left of a green area
(computed with PostGIS on a throw-away database). Areas smaller than `minAreaM2` and circles smaller than `minRadiusM` are dropped; at most
`maxPerCity` circles are kept per city (largest area first). A green area inside the radius of several cities stays with the city whose centre is nearest to it; this is decided first and the per-city limit is applied afterwards,
so a city whose largest parks all belong to a neighbour keeps its own smaller ones.
The numbers are in `parks/params.json`.

- `parks/cities/<COUNTRY>.json` - one city per line: `[id, lon, lat, radiusM]`. The city centres come from [GeoNames](https://www.geonames.org) (CC BY 4.0).
- `parks/data/<COUNTRY>.json` - `{ "version", "country", "source", "cities": { "<id>": [ { "name", "center": [lon, lat], "radiusM", "source": "osm", "ref" }, ... ] } }`,
  one circle per line. `name` is `null` for an unnamed area; `ref` is `way/123` or `relation/456`. A city without a suitable area has an empty list.
  The output is deterministic; `version` only increases when the content changes.
- `parks/out/<COUNTRY>.html` - a standalone spot-check map (Leaflet + OpenStreetMap tiles) with the smallest and the tightest circles listed.

**Summary.** The merge writes, to the log and to the run's summary page, the circles before and after per country, the number of cities without a circle, the cities that hit the statement timeout and the cities that lost all their circles (at most 50 names per country in the last list). A run that would leave a country with less than half of its circles stops, unless the `allow-shrink` box is ticked.

**Cleaning.** Before the per-city limit, the merge (full runs and `cities` patches alike) removes two kinds of circles, so a city can end up with fewer of them; the file format does not change:

- circles listed in `scripts/parks-exclude.json` (`excludeRefs`: `[{ "ref": "way/123", "reason": "..." }]`, empty by default). A malformed entry is an error; a ref that is not found is only a warning (a ref that an earlier run already removed is reported this way too);
- circles with the same centre within a city: one is kept - a named one first, then the larger radius, then the smaller OSM number.

The same rules can be applied to the committed files without a download or a database: `node parks/scripts/clean-parks.mjs`. It rewrites only the countries in which a circle was removed, raises `version` by one there, and prints the before / after count per country.
The data files have no free-distance figure, so the spot-check list of a page rebuilt this way holds the smallest circles only (the map is complete).

How to run: **Actions** -> **parks** -> **Run workflow**, pick a group (same groups as for the pet places), wait for the commit. The run has three stages like the pet-places workflow:
`plan` lists the regions as a job matrix (a region of one country, or one attributed to a country in the `assign` map of `scripts/regions.json`, and only if `parks/cities/<COUNTRY>.json` exists;
the others are logged as `Not used`), `build` runs one matrix job per region (at most 4 at a time, 350 minute limit), `merge` runs only if every `build` succeeded, merges the parts per country and commits
`parks/data` and `parks/out`; if any region failed nothing is committed and the failed regions are listed. Countries that are not in the run keep their files.
Each `build` job has its own PostGIS service container, downloads its region from Geofabrik, filters it with `osmium tags-filter`, exports the filtered file ONCE with `osmium export`,
loads the features into an indexed table of the scratch database and computes the circles city by city from that table (no per-city `osmium` run); the large `.pbf` is deleted right after the region. The job log carries a memory line every 2 seconds.
The country of `europe/ireland-and-northern-ireland` is `IE` and its cities are those of `parks/cities/IE.json` (city based, no subtraction needed); the cities of `GB` come from `europe/united-kingdom`.
A very large city can be added or redone later without a full run: give `cities` (e.g. the id of London) and tick `commit`; `plan` then keeps only the regions whose country list holds one of those ids,
only those cities are recomputed and patched into the existing `parks/data/<COUNTRY>.json` (all other cities stay as they are; a city that hits the timeout keeps its old circles), the html is regenerated and committed. Without `commit` a `cities` run is a trial
that commits nothing; its build log also lists the circles of each city (at most 40). `statement-timeout` (seconds, default 900) is the limit of one PostGIS statement of a city; raise it for a huge city. Locally the same patch is `--merge --patch`.
All parts of a country must be processed in the same (full) run (a file may not shrink to less than half without `--allow-shrink`). The workflow is independent of the other two.
The city lists (31,993 cities in 210 countries, all in `parks/cities/`) were exported with a script of the data owner: the `europe` group has about 6,800 cities in 45 countries (the largest DE 963, GB 804, FR 657, IT 598, ES 544);
the `americas` and `rest` groups add 165 countries (the largest IN 3,743, US 3,126, BR 2,278, CN 2,105, JP 1,217, RU 981).
**Large countries.** A country that is one region and has more cities than `maxCitiesPerJob` (`parks/scripts/parks-config.json`, 1000: a job of 963 cities took 111 of the 350 minutes; `maxCitiesPerJobByCountry` sets a lower limit for a single country, e.g. `CA` 60) is split by `plan` into several jobs
(`shard` k of N, matrix entries `shard` / `shards`; the part file is `<region>--s<k>of<N>.json`): each job computes every N-th city (sorted by id), the parts are merged as usual. A run with `cities` is never sharded.
**Split regions.** In `scripts/regions.json` the `split` regions are replaced by their sub-regions (the US state by state); such a sub-region holds only part of its country, so its job computes only the cities whose circle
(radius + `exclusionBufferM`) meets the bounding box in the header of the downloaded file (`osmium fileinfo -j`; a header without a bounding box is an error). A city near a border is computed in the parts on both sides; the merge
takes the union of the circles of all parts (one per `ref`, the larger radius wins), then continues as described above. A city that hits the statement timeout in one part adds nothing from that part (a warning names it)
and does not remove the circles of another part. A city that hits the timeout also has its five features with the most points logged. If a job has more cities than the limit of its country and no shard, the build logs a warning.
Locally (needs `osmium`, `ogr2ogr` / `ogrinfo` from `gdal-bin`, the water polygons file, the Node dependency of `parks/package.json` and a PostGIS database whose name contains `scratch`, `tmp`, `temp` or `parks`):

```sh
npm ci --prefix parks
node parks/scripts/build-parks.mjs --region europe/hungary --index index-v1.json --pbf hungary-latest.osm.pbf --sea water-polygons-split-4326.zip --parts-dir work/parts --pg-url postgres://user:pass@localhost/parks_scratch
node parks/scripts/build-parks.mjs --merge --parts-dir work/parts
```

Tests: `node --test test/*.test.mjs` (the parks tests that import `build-parks.mjs` need `npm ci --prefix parks`; they are skipped without it). The geometry tests of `test/parks-geo.test.mjs` also need PostGIS: set `PARKS_TEST_DATABASE_URL` to a scratch database, otherwise they are skipped.
`--no-sea` replaces `--sea` for a local trial without the sea. `parks/scripts/make-sample.mjs` writes a small synthetic OSM file (invented geometry, and with `--sea-out` a matching sea file) for trying the pipeline without a download.
The scripts `parks/scripts/*.mjs` use only `scripts/pet-places-lib.mjs` (region index parsing) besides Node.js built-ins and `pg`.

## Hiking trails

Marked hiking routes (OpenStreetMap relations with `type=route` and `route=hiking`), one file per country: `data/hiking-trails/<CC>.json`, with a spot-check map per country in `out/hiking-trails/<CC>.html` (open it in a browser; the lines are drawn in the marking colour).

File format:

    { "version": 1, "country": "HU", "extractDate": "2026-12-21", "source": "OpenStreetMap (ODbL)",
      "trails": [ [ref, color, network, name, refLabel, [[lon, lat], ...]], ... ] }

- `ref` is `r<relation id>#<n>`: the OSM relation and the running number of the line inside it (deterministic). The list is sorted by `ref`.
- `color` is the marking colour class: `blue`, `red`, `green`, `yellow` or `other`. It is the first known colour among the foreground part of `osmc:symbol` (third field, e.g. `blue:white:blue_bar` gives `blue`), its background part (second field) and the `colour` tag; anything else, or no marking, is `other`. The rule lives in one place: `TRAIL_COLOR_RULES` in `scripts/hiking-trails-lib.mjs`.
- `network` is `iwn`, `nwn`, `rwn` or `lwn` when OSM has it, otherwise `null`; `name` and `refLabel` (the route's `ref` tag, e.g. `OKT`) may be `null`.
- Each member way with no role, or the role `forward`, `backward` or `main`, becomes a separate line; a way that belongs to several routes is repeated for each route. Lines are simplified (Douglas-Peucker, 5 m), have 6 decimals and at most 500 points (longer ones are split, the pieces share an end point).

How it is built: the `hiking-trails` workflow (Actions, run manually; choose a group such as `hu-gb`, `europe`, `americas`, `rest`, or `custom` with a region list) downloads each Geofabrik region, reduces it to its hiking route relations with `osmium tags-filter r/route=hiking`, deletes the download, merges the parts per country and commits the result. The same can be done locally:

    node scripts/build-hiking-trails.mjs --country HU --pbf hungary-latest.osm.pbf --extract-date 2026-12-21

Parameters (tolerance, maximum points per line, maximum name length) are in `scripts/hiking-trails-config.json`. The scripts need Node 22 and, for `--pbf` input, `osmium-tool`. Output is deterministic: the same input gives byte-identical files. A country file may not shrink to less than half of the previous one unless `--allow-shrink` is given.

Data (c) OpenStreetMap contributors, available under the ODbL; the files here are a derived database and are shared under the same licence (share-alike).
