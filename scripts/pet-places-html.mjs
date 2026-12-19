// scripts/pet-places-html.mjs - per-country spot-check map of the pet places (colour per category, counts, toggles).
// Standalone file: the map uses Leaflet (cdnjs) + OpenStreetMap tiles; the data is embedded JSON. With the ODbL notice.
import { ODBL_NOTICE, CATEGORY_LABELS } from './pet-places-lib.mjs';

export const CATEGORY_COLORS = {
  dog_park: '#2b8a3e', vet: '#c92a2a', pet_shop: '#e8590c', grooming: '#ae3ec9', shelter: '#1971c2',
  dog_friendly: '#f08c00', water: '#0c8599', dog_waste: '#5f3dc4',
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** @param {{ country: string, countryName: string, places: any[][], byCategory: Record<string, number>, extractDate: string }} d */
export function renderPetPlacesHtml(d) {
  // the data JSON sits inside a <script>: `<` (so `</script>` too) and the line separators are escaped
  const json = JSON.stringify({ places: d.places, colors: CATEGORY_COLORS, labels: CATEGORY_LABELS, counts: d.byCategory })
    .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pet places - ${esc(d.country)}</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css">
<style>
 body { font: 14px/1.4 system-ui, sans-serif; margin: 0; color: #1c1c1c; background: #fff; }
 header { padding: 12px 16px; background: #10150a; color: #e9f5c4; }
 header h1 { margin: 0 0 4px; font-size: 18px; }
 main { display: grid; grid-template-columns: minmax(240px, 300px) 1fr; height: calc(100vh - 78px); }
 aside { overflow: auto; padding: 8px 12px; border-right: 1px solid #ccc; }
 #map { height: 100%; }
 label.cat { display: block; padding: 3px 0; cursor: pointer; }
 .dot { display: inline-block; width: 12px; height: 12px; border-radius: 50%; margin-right: 6px; vertical-align: -1px; }
 .muted { color: #666; }
 @media (max-width: 760px) { main { grid-template-columns: 1fr; height: auto; } #map { height: 60vh; } aside { border-right: 0; } }
</style>
</head>
<body>
<header>
 <h1>Pet places - ${esc(d.countryName)} (${esc(d.country)})</h1>
 <div>${d.places.length} places, extract: ${esc(d.extractDate)}. ${esc(ODBL_NOTICE)}</div>
</header>
<main>
 <aside>
  <h3>Categories</h3>
  <div id="cats"></div>
  <p class="muted">Click a point for its name, category and OSM identifier. Spot check: look at a neighbourhood you know - are the known vets and dog parks there, and is there an obviously wrong point? The identifier of a wrong point can be added to scripts/pet-places-exclude.json.</p>
 </aside>
 <div id="map"></div>
</main>
<script id="data" type="application/json">${json}</script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js"></script>
<script>
(function () {
  var D = JSON.parse(document.getElementById('data').textContent);
  var map = L.map('map', { preferCanvas: true }).setView([47, 19], 7);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors (ODbL)' }).addTo(map);
  var groups = {}, order = Object.keys(D.labels), all = [];
  order.forEach(function (c) { groups[c] = L.layerGroup().addTo(map); });
  D.places.forEach(function (p) {
    var m = L.circleMarker([p[4], p[3]], { radius: 5, color: D.colors[p[1]], weight: 1, fillOpacity: 0.7 });
    var tip = document.createElement('div');
    var b = document.createElement('b'); b.textContent = p[2] === null ? '(no name)' : p[2]; tip.appendChild(b);
    tip.appendChild(document.createElement('br'));
    tip.appendChild(document.createTextNode(D.labels[p[1]] + ' · ' + p[0]));
    m.bindPopup(tip); groups[p[1]].addLayer(m); all.push([p[4], p[3]]);
  });
  var box = document.getElementById('cats');
  order.forEach(function (c) {
    var l = document.createElement('label'); l.className = 'cat';
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
    cb.onchange = function () { if (cb.checked) map.addLayer(groups[c]); else map.removeLayer(groups[c]); };
    var dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = D.colors[c];
    l.appendChild(cb); l.appendChild(dot); l.appendChild(document.createTextNode(D.labels[c] + ' (' + (D.counts[c] || 0) + ')'));
    box.appendChild(l);
  });
  if (all.length) map.fitBounds(L.latLngBounds(all).pad(0.05));
})();
</script>
</body>
</html>
`;
}
