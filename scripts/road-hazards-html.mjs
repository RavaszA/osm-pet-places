// scripts/road-hazards-html.mjs - per-country spot-check map of the road hazards (motorway / motorroad lines in red / orange, pedestrian crossings in green).
// Standalone file: the map uses Leaflet (cdnjs) + OpenStreetMap tiles; the data is embedded JSON. With the ODbL notice.
import { ODBL_NOTICE } from './pet-places-lib.mjs';
import { KIND_LABELS } from './road-hazards-lib.mjs';

export const KIND_COLORS = { motorway: '#c92a2a', motorroad: '#e8590c', crossing: '#2b8a3e' };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** @param {{ country: string, countryName: string, lines: any[][], byKind: Record<string, number>, extractDate: string }} d */
export function renderRoadHazardsHtml(d) {
  // the data JSON sits inside a <script>: `<` (so `</script>` too) and the line separators are escaped
  const json = JSON.stringify({ lines: d.lines, colors: KIND_COLORS, labels: KIND_LABELS, counts: d.byKind })
    .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Motorways and motorroads - ${esc(d.country)}</title>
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
 <h1>Motorways and motorroads - ${esc(d.countryName)} (${esc(d.country)})</h1>
 <div>${d.lines.length} lines, extract: ${esc(d.extractDate)}. ${esc(ODBL_NOTICE)}</div>
</header>
<main>
 <aside>
  <h3>Kinds</h3>
  <div id="cats"></div>
  <p class="muted">Click a line for its kind and OpenStreetMap identifier. Spot check: look at a neighbourhood you know - motorways are red, motorroads orange, and pedestrian bridges and underpasses near them green. Is a known footbridge missing, or is there an obviously wrong line?</p>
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
  order.forEach(function (k) { groups[k] = L.layerGroup().addTo(map); });
  D.lines.forEach(function (l) {
    var pts = l[2].map(function (c) { return [c[1], c[0]]; });
    var m = L.polyline(pts, { color: D.colors[l[1]], weight: l[1] === 'crossing' ? 4 : 3, opacity: 0.85 });
    var tip = document.createElement('div');
    var b = document.createElement('b'); b.textContent = D.labels[l[1]]; tip.appendChild(b);
    tip.appendChild(document.createElement('br'));
    tip.appendChild(document.createTextNode(l[0]));
    m.bindPopup(tip); groups[l[1]].addLayer(m); all.push(pts[0]);
  });
  var box = document.getElementById('cats');
  order.forEach(function (k) {
    var lab = document.createElement('label'); lab.className = 'cat';
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
    cb.onchange = function () { if (cb.checked) map.addLayer(groups[k]); else map.removeLayer(groups[k]); };
    var dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = D.colors[k];
    lab.appendChild(cb); lab.appendChild(dot); lab.appendChild(document.createTextNode(D.labels[k] + ' (' + (D.counts[k] || 0) + ')'));
    box.appendChild(lab);
  });
  if (all.length) map.fitBounds(L.latLngBounds(all).pad(0.05));
})();
</script>
</body>
</html>
`;
}
