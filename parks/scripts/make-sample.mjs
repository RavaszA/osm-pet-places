// parks/scripts/make-sample.mjs - writes a SYNTHETIC OSM XML file (invented geometry, not real OpenStreetMap data) for local tests of the parks pipeline.
// The scene is centred on lat 47.5, lon 19.05; sizes are in metres. Usage:
//   node parks/scripts/make-sample.mjs --out work/sample.osm [--sea-out work/sample-sea.geojson]
//   osmium sort work/sample.osm -o work/sample.osm.pbf --overwrite      (osmium needs sorted input)
import { writeFileSync } from 'node:fs';

export const SAMPLE_CENTER = { lat: 47.5, lon: 19.05 };
const dLat = (m) => m / 111320;
const dLon = (m) => m / (111320 * Math.cos((SAMPLE_CENTER.lat * Math.PI) / 180));
const P = (x, y) => [Math.round((SAMPLE_CENTER.lon + dLon(x)) * 1e7) / 1e7, Math.round((SAMPLE_CENTER.lat + dLat(y)) * 1e7) / 1e7];
const rect = (cx, cy, w, h) => [P(cx - w / 2, cy - h / 2), P(cx + w / 2, cy - h / 2), P(cx + w / 2, cy + h / 2), P(cx - w / 2, cy + h / 2), P(cx - w / 2, cy - h / 2)];

/** The scene: ways { id, tags, pts } and one multipolygon relation. */
export function sampleScene() {
  const ways = [
    { id: 1001, tags: { leisure: 'park', name: 'Big Park' }, pts: rect(0, 0, 400, 400) },
    { id: 2001, tags: { highway: 'secondary' }, pts: [P(0, -300), P(0, 300)] },
    { id: 2004, tags: { highway: 'footway' }, pts: [P(-300, 100), P(300, 100)] },
    { id: 2002, tags: { natural: 'water' }, pts: rect(150, 150, 80, 80) },
    { id: 1002, tags: { leisure: 'park', name: 'Pocket Park' }, pts: rect(600, 0, 50, 50) },
    { id: 1003, tags: { leisure: 'recreation_ground', name: 'Narrow Strip' }, pts: rect(0, -500, 280, 20) },
    { id: 1004, tags: { leisure: 'garden', access: 'private', name: 'Closed Garden' }, pts: rect(600, 300, 100, 100) },
    { id: 1005, tags: { leisure: 'garden' }, pts: rect(-600, 0, 120, 120) },
    { id: 1006, tags: { leisure: 'nature_reserve', name: 'Reserve' }, pts: rect(-600, 400, 300, 300) },
    { id: 2003, tags: { natural: 'wood' }, pts: rect(-525, 400, 150, 300) },
    { id: 1007, tags: { leisure: 'park', name: 'Park Next To School' }, pts: rect(-600, -500, 200, 200) },
    { id: 2005, tags: { amenity: 'school' }, pts: rect(-550, -500, 100, 200) },
    { id: 1008, tags: { landuse: 'meadow', name: 'Meadow', access: 'no' }, pts: rect(900, 900, 200, 200) },
    { id: 1009, tags: { landuse: 'grass', name: 'Grass Area' }, pts: rect(900, -900, 160, 160) },
    { id: 1010, tags: { leisure: 'dog_park', name: 'Dog Run' }, pts: rect(900, 0, 100, 100) },
    { id: 1011, tags: { landuse: 'village_green', name: 'Village Green' }, pts: rect(1100, 0, 100, 100) },
    { id: 1012, tags: { leisure: 'park', name: 'Park By The Railway' }, pts: rect(0, 1000, 200, 100) },
    { id: 2006, tags: { railway: 'rail' }, pts: [P(-150, 1000), P(150, 1000)] },
    // a park with a closed ring road in it (a roundabout-like loop): the ring is a LINE, its inside is not excluded
    { id: 1013, tags: { leisure: 'park', name: 'Loop Park' }, pts: rect(-900, -900, 300, 300) },
    { id: 2007, tags: { highway: 'tertiary' }, pts: rect(-900, -900, 120, 120) },
    // a second park far to the east, only inside the "far" city of the multi-city samples
    { id: 1014, tags: { leisure: 'park', name: 'Far East Park' }, pts: rect(4200, 0, 300, 300) },
    // a coastline running south (land on its left = east, sea on its right = west) through a park, and a park with a marsh in it
    { id: 2008, tags: { natural: 'coastline' }, pts: [P(-1300, 3000), P(-1300, -3000)] },
    { id: 1015, tags: { leisure: 'park', name: 'Shore Park' }, pts: rect(-1300, 0, 300, 300) },
    { id: 1016, tags: { leisure: 'park', name: 'Marsh Park' }, pts: rect(-1000, 700, 200, 200) },
    { id: 2009, tags: { natural: 'wetland' }, pts: rect(-960, 700, 120, 200) },
    // members of the multipolygon (untagged)
    { id: 1301, tags: {}, pts: rect(0, 600, 260, 260) },
    { id: 1302, tags: {}, pts: rect(0, 600, 100, 100) },
  ];
  const relations = [
    { id: 3001, tags: { type: 'multipolygon', leisure: 'park', name: 'Lake Park' }, members: [[1301, 'outer'], [1302, 'inner']] },
  ];
  return { ways, relations };
}

export function sampleOsmXml() {
  const { ways, relations } = sampleScene();
  const nodes = new Map(); let nid = 100000; const key = (p) => `${p[0]},${p[1]}`;
  const nodeId = (p) => { if (!nodes.has(key(p))) nodes.set(key(p), { id: nid++, p }); return nodes.get(key(p)).id; };
  const wayXml = ways.map((w) => {
    const refs = w.pts.map(nodeId);
    const tags = Object.entries(w.tags).map(([k, v]) => `    <tag k="${k}" v="${v}"/>`).join('\n');
    return `  <way id="${w.id}" version="1" timestamp="2026-01-01T00:00:00Z">\n${refs.map((r) => `    <nd ref="${r}"/>`).join('\n')}\n${tags}\n  </way>`;
  });
  const relXml = relations.map((r) => `  <relation id="${r.id}" version="1" timestamp="2026-01-01T00:00:00Z">\n${r.members.map(([ref, role]) => `    <member type="way" ref="${ref}" role="${role}"/>`).join('\n')}\n${Object.entries(r.tags).map(([k, v]) => `    <tag k="${k}" v="${v}"/>`).join('\n')}\n  </relation>`);
  const nodeXml = [...nodes.values()].map(({ id, p }) => `  <node id="${id}" version="1" timestamp="2026-01-01T00:00:00Z" lat="${p[1]}" lon="${p[0]}"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="synthetic sample">\n${[...nodeXml, ...wayXml, ...relXml].join('\n')}\n</osm>\n`;
}

/** The sea of the scene (invented): west of the coastline, as GeoJSON that stands for the world-wide water polygons (--sea). */
export function sampleSeaGeoJson() {
  return JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [rect(-5650, 0, 8700, 10000)] } }] });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const i = process.argv.indexOf('--out');
  if (i < 0 || !process.argv[i + 1]) { console.error('Required: --out <file.osm>'); process.exit(1); }
  writeFileSync(process.argv[i + 1], sampleOsmXml());
  const s = process.argv.indexOf('--sea-out');
  if (s >= 0 && process.argv[s + 1]) writeFileSync(process.argv[s + 1], sampleSeaGeoJson());
}
