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

## License

The data is © OpenStreetMap contributors, available under the
[ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) (see `LICENSE-DATA.md`).
The scripts are MIT licensed (see `LICENSE`).
