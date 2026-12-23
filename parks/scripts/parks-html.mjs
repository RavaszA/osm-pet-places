// parks/scripts/parks-html.mjs - a standalone spot-check page per country: the circles on a map, with the smallest and the tightest ones listed.
// The map is Leaflet (cdnjs) with OpenStreetMap tiles; the data is embedded JSON. (c) OpenStreetMap contributors, ODbL.
import { ODBL_NOTICE } from './parks-lib.mjs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Spot-check suggestions: the smallest radii and the circles closest to an excluding feature (by the free distance beyond the circle), at most `n` in total.
 * @param {{ cityId: string, name: string|null, ref: string, radiusM: number, clearanceM: number|null }[]} circles
 */
export function suggestSpotChecks(circles, n) {
  const label = (c) => c.name ?? c.ref;
  const half = Math.ceil(n / 2);
  const key = (c) => `${c.cityId}/${c.ref}`;
  const bySmall = [...circles].sort((a, b) => a.radiusM - b.radiusM || (key(a) < key(b) ? -1 : 1)).slice(0, half);
  const picked = new Set(bySmall.map(key));
  const byClear = circles.filter((c) => c.clearanceM !== null && !picked.has(key(c)))
    .sort((a, b) => a.clearanceM - b.clearanceM || (key(a) < key(b) ? -1 : 1)).slice(0, n - bySmall.length);
  return [...bySmall.map((c) => ({ ...c, label: label(c), why: 'smallest radius' })), ...byClear.map((c) => ({ ...c, label: label(c), why: 'closest to an excluded feature' }))];
}

const SPOT_CHECKS = 10;

/**
 * The page of one country from its city list and circles.
 * @param {{ country: string, cities: { id: string, lat: number, lon: number }[], byCity: Record<string, object[]>, spotInput: object[], circles: number }} d
 * @returns {{ html: string, spot: object[] }}
 */
export function renderCountryPage({ country, cities, byCity, spotInput, circles }) {
  const rows = [...cities].sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((c) => ({ id: c.id, lat: c.lat, lon: c.lon, parks: (byCity[c.id] ?? []).map((x) => ({ name: x.name, ref: x.ref, center: x.center, radiusM: x.radiusM })) }));
  const countryName = (() => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(country) ?? country; } catch { return country; } })();
  const spot = suggestSpotChecks(spotInput, SPOT_CHECKS);
  return { html: renderParksHtml({ country, countryName, cities: rows, spot, totals: { cities: cities.length, circles } }), spot };
}

/** @param {{ country: string, countryName: string, cities: { id: string, lat: number, lon: number, parks: object[] }[], spot: object[], totals: object }} d
 * Without any free-distance figure (a page rebuilt from the data file alone) the list has only the smallest circles and no "Free (m)" column. */
export function renderParksHtml(d) {
  const json = JSON.stringify({ cities: d.cities, spot: d.spot }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const hasFree = d.spot.some((s) => s.clearanceM !== null && s.clearanceM !== undefined);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Free circles in green areas - ${esc(d.country)}</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css">
<style>
 body { font: 14px/1.4 system-ui, sans-serif; margin: 0; color: #1c1c1c; background: #fff; }
 header { padding: 12px 16px; background: #10150a; color: #e9f5c4; }
 header h1 { margin: 0 0 4px; font-size: 18px; }
 main { display: grid; grid-template-columns: minmax(280px, 380px) 1fr; gap: 0; height: calc(100vh - 78px); }
 aside { overflow: auto; padding: 8px 12px; border-right: 1px solid #ccc; }
 #map { height: 100%; }
 table { border-collapse: collapse; width: 100%; font-size: 13px; }
 td, th { border-bottom: 1px solid #ddd; padding: 3px 4px; text-align: left; vertical-align: top; }
 tr.go { cursor: pointer; } tr.go:hover { background: #f2f7e0; }
 .muted { color: #666; } select, input { width: 100%; box-sizing: border-box; margin: 4px 0; padding: 4px; }
 @media (max-width: 760px) { main { grid-template-columns: 1fr; height: auto; } #map { height: 60vh; } aside { border-right: 0; } }
</style>
</head>
<body>
<header>
 <h1>Free circles in green areas - ${esc(d.countryName)} (${esc(d.country)})</h1>
 <div>${d.totals.cities} cities, ${d.totals.circles} circles. ${esc(ODBL_NOTICE)}</div>
</header>
<main>
 <aside>
  <label>City <input id="q" placeholder="filter by id"></label>
  <select id="city" size="1"></select>
  <h3>Circles in the city</h3>
  <table id="parks"><thead><tr><th>Name / reference</th><th>Radius (m)</th></tr></thead><tbody></tbody></table>
  <h3>Spot-check suggestions</h3>
  <p class="muted">${hasFree ? 'The smallest circles and those closest to an excluded feature (water, road, railway, school, playground, forest, private land).' : 'The smallest circles.'} Click to jump to the map.</p>
  <table id="spot"><thead><tr><th>City / area</th><th>Radius</th>${hasFree ? '<th>Free (m)</th>' : ''}</tr></thead><tbody></tbody></table>
 </aside>
 <div id="map"></div>
</main>
<script id="data" type="application/json">${json}</script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js"></script>
<script>
(function () {
  var D = JSON.parse(document.getElementById('data').textContent);
  var map = L.map('map').setView([47, 19], 7);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors (ODbL)' }).addTo(map);
  var layer = L.layerGroup().addTo(map);
  var sel = document.getElementById('city'), q = document.getElementById('q');
  function el(t, txt) { var e = document.createElement(t); e.textContent = txt; return e; }
  function label(p) { return p.name === null ? p.ref : p.name; }
  function fillCities() {
    var f = q.value.toLowerCase(); sel.innerHTML = '';
    D.cities.filter(function (c) { return !f || c.id.toLowerCase().indexOf(f) >= 0; }).forEach(function (c) {
      var o = el('option', c.id + ' (' + c.parks.length + ')'); o.value = c.id; sel.appendChild(o);
    });
    if (sel.options.length) show(sel.value);
  }
  function show(id, focus) {
    var c = D.cities.filter(function (x) { return x.id === id; })[0]; if (!c) return;
    layer.clearLayers(); var tb = document.querySelector('#parks tbody'); tb.innerHTML = '';
    c.parks.forEach(function (p) {
      var ci = L.circle([p.center[1], p.center[0]], { radius: p.radiusM, color: '#2b8a3e', weight: 2, fillOpacity: 0.25 }).addTo(layer);
      ci.bindTooltip(label(p) + ' - ' + p.radiusM + ' m');
      var tr = document.createElement('tr'); tr.className = 'go';
      tr.appendChild(el('td', label(p))); tr.appendChild(el('td', String(p.radiusM)));
      tr.onclick = function () { map.setView([p.center[1], p.center[0]], 17); };
      tb.appendChild(tr);
    });
    if (focus) map.setView([focus.center[1], focus.center[0]], 17);
    else if (c.parks.length) map.fitBounds(L.featureGroup(layer.getLayers()).getBounds().pad(0.2)); else map.setView([c.lat, c.lon], 12);
  }
  sel.onchange = function () { show(sel.value); }; q.oninput = fillCities;
  var sb = document.querySelector('#spot tbody');
  D.spot.forEach(function (s) {
    var tr = document.createElement('tr'); tr.className = 'go';
    tr.appendChild(el('td', s.cityId + ' / ' + s.label + ' - ' + s.why)); tr.appendChild(el('td', String(s.radiusM)));${hasFree ? " tr.appendChild(el('td', s.clearanceM === null ? '-' : String(s.clearanceM)));" : ''}
    tr.onclick = function () { sel.value = s.cityId; show(s.cityId, s); }; sb.appendChild(tr);
  });
  fillCities();
})();
</script>
</body>
</html>
`;
}
