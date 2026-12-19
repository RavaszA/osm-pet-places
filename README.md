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

- Regions are downloaded one at a time, filtered with [osmium-tool](https://osmcode.org/osmium-tool/),
  and the large `.pbf` is deleted right away, so the run fits on a standard runner.
- All parts of one country must be processed in the **same run** (for example all US states in
  `americas`). The extractor refuses to overwrite a country file with less than half of its
  previous places unless `--allow-shrink` is given.
- A Geofabrik region that covers several countries at once (for example
  `europe/ireland-and-northern-ireland`) cannot be split by country and is skipped with a message.
- Runs are manual; there is no schedule.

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
