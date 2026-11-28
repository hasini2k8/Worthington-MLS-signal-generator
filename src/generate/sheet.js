// Generates printable MLS-style listing sheets (one HTML file per listing) and an index page.
// Visual direction: a broker's printed feature sheet — serif display type, hairline rules,
// tabular figures, one accent colour. No cards, no pills.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
/** JSON safe to inline in a <script> block. */
const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function money(v, currency = 'USD') {
  if (v == null) return '—';
  return new Intl.NumberFormat(currency === 'CAD' ? 'en-CA' : 'en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(v);
}
const compact = (v) => (v == null ? '—' : v >= 1e6 ? `$${(v / 1e6).toFixed(2).replace(/\.?0+$/, '')}M` : `$${Math.round(v / 1e3)}k`);
const n = (v, suffix = '') => (v == null ? '—' : `${Number(v).toLocaleString('en-US')}${suffix}`);
const date = (v) => (v ? new Date(v).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '—');
const shortDate = (v) => (v ? new Date(v).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '—');
export const fileName = (l) => `${l.uid.replace(/[^a-z0-9_-]+/gi, '_')}.html`;
const safeUrl = (u) => (u && /^https?:\/\//i.test(u) ? u : null);
const median = (xs) => {
  const s = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const STATUS_LABEL = { Active: 'For sale', Pending: 'Pending', Sold: 'Sold', Leased: 'Leased', ForRent: 'For lease', Unknown: 'Status unknown' };
const SOURCE_LABEL = { realtor_ca: 'Realtor.ca', zillow: 'Zillow', redfin: 'Redfin', realtor_com: 'Realtor.com', us_multi: 'Zillow · Realtor · Redfin', other: 'Other' };
const statusLabel = (s) => STATUS_LABEL[s] ?? s;
const headlinePrice = (l) => (l.status === 'Sold' && l.soldPrice ? l.soldPrice : l.listPrice);
/** Sold, but the sale price is not public (non-disclosure states): the figure shown is the last list price. */
const undisclosed = (l) => l.status === 'Sold' && l.soldPrice == null && l.listPrice != null;
const priceText = (l) => `${money(headlinePrice(l), l.currency)}${undisclosed(l) ? '<sup>†</sup>' : ''}${l.transactionType === 'Lease' ? '<small>/mo</small>' : ''}`;
const ppsfOf = (l) => (headlinePrice(l) && l.livingAreaSqft && l.transactionType !== 'Lease' ? headlinePrice(l) / l.livingAreaSqft : null);
const typeLabel = (t) => (t ? titleCase(t).replace(/^Condos$/, 'Condo').replace(/^Townhomes$/, 'Townhome').replace(/^Mobile$/, 'Mobile home') : null);
const summaryLine = (l) => [
  l.bedrooms != null && `${n(l.bedrooms)} bd`, l.bathrooms != null && `${n(l.bathrooms)} ba`,
  l.livingAreaSqft && `${n(l.livingAreaSqft)} sq ft`, typeLabel(l.propertyType),
].filter(Boolean).join('<span class="dot">·</span>');
function titleCase(s) {
  return String(s).replace(/_/g, ' ').toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
}
// Realtor.ca writes addresses in caps ("1304 - 100 SAMPLE STREET W"); soften to title case.
const addressText = (s) => (s && s === s.toUpperCase() ? s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(Nw|Ne|Sw|Se|N|S|E|W)\b$/i, (m) => m.toUpperCase()) : s);
const hasGeo = (l) => l.latitude != null && l.longitude != null;

const FONTS = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
  + '<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=Source+Serif+4:opsz,wght@8..60,400;8..60,600&display=swap" rel="stylesheet">';
const LEAFLET_CSS = '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">';
const LEAFLET_JS = '<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>';

// Shared map helper: CARTO Positron / Dark Matter tiles to match the page, status-coloured dots.
const MAP_JS = `
function mlsMap(el, points, opts){
  if(!window.L||!points.length) return null;
  const css=getComputedStyle(document.documentElement), v=k=>css.getPropertyValue(k).trim();
  const dark=matchMedia('(prefers-color-scheme: dark)').matches&&document.documentElement.dataset.theme!=='light'||document.documentElement.dataset.theme==='dark';
  const map=L.map(el,{scrollWheelZoom:false,attributionControl:true});
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,className:dark?'tiles dark':'tiles',
    attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(map);
  const colour={Active:v('--accent'),Pending:v('--pending'),Sold:v('--sold')};
  const layer=L.layerGroup().addTo(map), markers=[];
  for(const p of points){
    const m=L.circleMarker([p.lat,p.lng],{radius:p.subject?9:6,weight:p.subject?3:1.5,color:p.subject?v('--ink'):v('--paper'),fillColor:colour[p.status]||v('--muted'),fillOpacity:.95});
    if(p.html) m.bindPopup(p.html,{closeButton:false});
    m.addTo(layer); markers.push(m);
  }
  map.fitBounds(L.latLngBounds(points.map(p=>[p.lat,p.lng])).pad(.08),{maxZoom:15});
  el.addEventListener('click',()=>map.scrollWheelZoom.enable(),{once:true});
  return {map,layer,markers};
}`;

const CSS = `
:root{--paper:#f6f4ef;--ink:#1b1a17;--muted:#6d685e;--faint:#9a9488;--rule:#d8d2c6;--rule-strong:#1b1a17;--accent:#1f4a3b;--sold:#8a3424;--pending:#9a6a12;--field:#fffdf8;
--serif:"Source Serif 4",Georgia,serif;--sans:"IBM Plex Sans",system-ui,sans-serif}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--paper:#141412;--ink:#ece8df;--muted:#a39d91;--faint:#77726a;--rule:#34322d;--rule-strong:#ece8df;--accent:#8cc2a8;--sold:#e39a85;--pending:#e0b860;--field:#1c1b18}}
:root[data-theme=dark]{--paper:#141412;--ink:#ece8df;--muted:#a39d91;--faint:#77726a;--rule:#34322d;--rule-strong:#ece8df;--accent:#8cc2a8;--sold:#e39a85;--pending:#e0b860;--field:#1c1b18}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 var(--sans);font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration-color:var(--rule);text-underline-offset:3px}a:hover{text-decoration-color:currentColor}
button{font:inherit;color:inherit;cursor:pointer}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.page{max-width:1120px;margin:0 auto;padding:0 32px 64px}
.mast{display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:22px 0 14px;border-bottom:1px solid var(--rule-strong);font-size:13px}
.mast .mark{font-family:var(--serif);font-size:17px;font-weight:600;letter-spacing:.01em;text-decoration:none}
.mast .meta{color:var(--muted)}
.eyebrow{font-size:11.5px;font-weight:500;letter-spacing:.09em;text-transform:uppercase;color:var(--muted)}
.status{color:var(--accent)}.status.Sold{color:var(--sold)}.status.Pending{color:var(--pending)}
.dot{margin:0 .55em;color:var(--faint)}
small{font-size:.55em;font-weight:400;color:var(--muted);margin-left:2px}
sup{font-size:.6em;color:var(--muted);margin-left:1px}
.btn{display:inline-flex;align-items:center;gap:8px;height:38px;padding:0 16px;border:1px solid var(--rule-strong);background:transparent;font-size:14px;font-weight:500;border-radius:2px;text-decoration:none}
.btn:hover{background:var(--ink);color:var(--paper)}
.map{height:340px;border:1px solid var(--rule);background:var(--rule);z-index:0}
.leaflet-container{font:13px/1.4 var(--sans);background:var(--rule)}
.tiles{filter:grayscale(1) sepia(.12) contrast(.9) brightness(1.04)}
.tiles.dark{filter:grayscale(1) invert(1) contrast(.85) brightness(.9)}
.leaflet-popup-content-wrapper,.leaflet-popup-tip{background:var(--paper);color:var(--ink);border-radius:2px;box-shadow:0 2px 12px rgb(0 0 0/.18)}
.leaflet-popup-content{margin:10px 12px}.leaflet-popup-content a{text-decoration:none}
.pop b{display:block;font:600 15px/1.25 var(--serif)}.pop span{color:var(--muted);font-size:12.5px}
.leaflet-control-attribution{background:color-mix(in srgb,var(--paper) 80%,transparent)!important;color:var(--muted)!important}
.leaflet-control-attribution a{color:var(--muted)!important}

/* listing sheet */
.head{display:grid;grid-template-columns:1fr auto;gap:8px 40px;align-items:end;padding:36px 0 28px;border-bottom:1px solid var(--rule)}
.head h1{font:600 clamp(28px,4.2vw,42px)/1.08 var(--serif);letter-spacing:-.012em;margin:10px 0 8px}
.head .loc{color:var(--muted);font-size:16px}
.head .price{font:600 clamp(28px,3.8vw,38px)/1 var(--serif);text-align:right;white-space:nowrap}
.head .sum{grid-column:1/-1;margin-top:14px;font-size:15px}
.head .was{display:block;text-align:right;font-size:13px;color:var(--muted);margin-top:8px}
.photos{position:relative;display:grid;grid-template-columns:2fr 1fr 1fr;grid-template-rows:1fr 1fr;gap:4px;margin-top:28px;aspect-ratio:2.4/1}
.photos.n1{grid-template-columns:1fr;grid-template-rows:1fr;aspect-ratio:16/8}
.photos.n2{grid-template-columns:2fr 1fr;grid-template-rows:1fr}
.photos.n3{grid-template-columns:2fr 1fr}
.photos button{padding:0;border:0;background:var(--rule);overflow:hidden;min-height:0}
.photos button:first-child{grid-row:1/-1}
.photos.n3 button:first-child{grid-row:1/3}
.photos img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .4s ease}
.photos button:hover img{transform:scale(1.02)}
.photos .all{position:absolute;right:12px;bottom:12px;height:34px;padding:0 14px;background:var(--paper);border-color:var(--paper);font-size:13px}
.photos .all:hover{background:var(--ink);border-color:var(--ink);color:var(--paper)}
dialog.lb{width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;border:0;background:#0d0d0c;color:#ece8df}
dialog.lb::backdrop{background:#0d0d0c}
.lb .stage{position:absolute;inset:56px 72px 64px;display:flex;align-items:center;justify-content:center}
.lb .stage img{max-width:100%;max-height:100%;object-fit:contain}
.lb .bar{position:absolute;left:0;right:0;top:0;height:56px;display:flex;align-items:center;justify-content:space-between;padding:0 20px;font-size:13px;color:#a39d91}
.lb .bar b{color:#ece8df;font:600 15px var(--serif)}
.lb .nav{position:absolute;top:50%;transform:translateY(-50%);width:48px;height:48px;border:1px solid #3a3833;background:transparent;color:#ece8df;font-size:22px;border-radius:50%}
.lb .nav:hover{background:#ece8df;color:#0d0d0c}.lb .prev{left:14px}.lb .next{right:14px}
.lb .close{border:0;background:none;color:#ece8df;font-size:14px}
.lb .count{position:absolute;bottom:22px;left:0;right:0;text-align:center;font-size:13px;color:#a39d91}
.cols{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:56px;margin-top:36px}
section{margin-top:40px}section:first-child{margin-top:0}
h2{font:600 12px/1 var(--sans);letter-spacing:.09em;text-transform:uppercase;margin:0 0 14px;padding-bottom:10px;border-bottom:1px solid var(--rule-strong)}
.remarks{font:400 18px/1.6 var(--serif);margin:0;white-space:pre-line;max-width:62ch}
.legend{display:flex;gap:16px;flex-wrap:wrap;margin-top:10px;font-size:12.5px;color:var(--muted)}
.legend i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:6px;vertical-align:0}
dl{margin:0;display:grid;grid-template-columns:auto 1fr}
dt,dd{padding:8px 0;border-bottom:1px solid var(--rule);margin:0}
dt{color:var(--muted);padding-right:24px}dd{text-align:right}
.figures{display:grid;grid-template-columns:1fr 1fr;margin-bottom:6px}
.figures div{padding:12px 0 14px 20px;border-bottom:1px solid var(--rule);border-left:1px solid var(--rule)}
.figures div:nth-child(odd){padding-left:0;border-left:0}
.figures .eyebrow{white-space:nowrap}
.figures b{display:block;font:600 24px/1.2 var(--serif);margin-top:4px}
.figures .key b{color:var(--accent)}
.vs{font-size:13px;color:var(--muted);margin:10px 0 0}
table{width:100%;border-collapse:collapse;font-size:14px}
th{font-weight:500;font-size:11.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);text-align:left;padding:10px 10px 8px 0;border-bottom:1px solid var(--rule)}
td{padding:10px 10px 10px 0;border-bottom:1px solid var(--rule);vertical-align:top}
.r{text-align:right}th:last-child,td:last-child{padding-right:0}
.scroll{overflow-x:auto}
.agent p{margin:0 0 2px}.agent .name{font-weight:600}
.src{margin-top:16px;font-size:14px}
.fine{margin-top:56px;padding-top:14px;border-top:1px solid var(--rule);font-size:12px;color:var(--faint);max-width:80ch}

/* index */
.intro{padding:40px 0 26px}
.intro h1{font:600 clamp(32px,5vw,52px)/1.02 var(--serif);letter-spacing:-.018em;margin:8px 0 0}
.stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));border-top:1px solid var(--rule-strong);border-bottom:1px solid var(--rule)}
.stats div{padding:14px 18px 16px;border-left:1px solid var(--rule)}
.stats div:first-child{border-left:0;padding-left:0}
.stats b{display:block;font:600 clamp(22px,2.6vw,28px)/1.15 var(--serif);margin:6px 0 2px}
.stats .sub{font-size:12.5px;color:var(--muted)}
.tools{position:sticky;top:0;z-index:5;background:var(--paper);padding:18px 0 0;margin-top:22px}
.tabrow{display:flex;justify-content:space-between;align-items:end;gap:16px;border-bottom:1px solid var(--rule)}
.tabs{display:flex;gap:26px;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}
.tabs button{background:none;border:0;padding:8px 0 11px;font-size:14.5px;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap}
.tabs button:hover{color:var(--ink)}
.tabs button[aria-pressed=true]{color:var(--ink);font-weight:500;border-bottom-color:var(--ink)}
.tabs i{font-style:normal;color:var(--faint);margin-left:5px;font-size:13px}
.view{display:inline-flex;margin-bottom:8px}
.view button{height:32px;padding:0 14px;border:1px solid var(--rule);background:transparent;font-size:13px;color:var(--muted)}
.view button+button{border-left:0}
.view button[aria-pressed=true]{background:var(--ink);border-color:var(--ink);color:var(--paper)}
.controls{display:flex;gap:10px;flex-wrap:wrap;align-items:center;padding:14px 0}
.controls input,.controls select{font:inherit;font-size:14px;color:var(--ink);background:var(--field);border:1px solid var(--rule);border-radius:2px;padding:7px 10px;height:38px}
.controls input{flex:1 1 240px;min-width:0}.controls input:focus,.controls select:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:transparent}
.controls .reset{background:none;border:0;color:var(--muted);font-size:13.5px;text-decoration:underline;text-decoration-color:var(--rule);text-underline-offset:3px;padding:0 4px}
.controls .reset:hover{color:var(--ink)}
#count{margin-left:auto;font-size:13.5px;color:var(--muted);white-space:nowrap}
.reg{border-top:1px solid var(--rule-strong)}
.row{display:grid;grid-template-columns:96px minmax(0,2.3fr) minmax(0,1.25fr) .45fr .45fr .65fr .7fr 1fr;gap:0 18px;align-items:center;padding:12px 0;border-bottom:1px solid var(--rule);text-decoration:none}
.row.hd{padding:10px 0;font-size:11.5px;font-weight:500;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.nothumb .row{grid-template-columns:minmax(0,2.3fr) minmax(0,1.25fr) .45fr .45fr .65fr .7fr 1fr}
.row[hidden]{display:none}
a.row:hover{background:color-mix(in srgb,var(--accent) 5%,transparent)}
a.row:hover .addr{text-decoration:underline;text-underline-offset:3px;text-decoration-color:var(--rule)}
.row img,.row .ph{width:100%;aspect-ratio:4/3;object-fit:cover;display:block;background:var(--rule)}
.row .addr{font:600 17px/1.3 var(--serif)}.row .city{display:block;font:400 13px/1.4 var(--sans);color:var(--muted);margin-top:2px}
.row .st .when{display:block;font-size:12.5px;color:var(--muted);letter-spacing:0;text-transform:none;font-weight:400;margin-top:3px}
.row .p{font-weight:600;text-align:right;white-space:nowrap}.row .num{text-align:right}
.hd button{all:unset;cursor:pointer}.hd button:hover{color:var(--ink)}.hd button[aria-sort]::after{content:" ↓"}.hd button[aria-sort=ascending]::after{content:" ↑"}
.empty{padding:48px 0;color:var(--muted);text-align:center;display:none}
.more{display:flex;justify-content:center;margin-top:28px}
#mapview{display:none}
#mapview .map{height:min(72vh,680px)}
.mapview #mapview{display:block}.mapview #listview{display:none}

@media (max-width:860px){
  .stats{grid-template-columns:repeat(2,minmax(0,1fr))}
  .stats div{border-left:0;padding-left:0;border-bottom:1px solid var(--rule)}
  .stats div:nth-child(even){padding-left:18px;border-left:1px solid var(--rule)}
  .stats div:last-child{border-bottom:0}
}
@media (max-width:760px){
  .page{padding:0 16px 48px}
  .head{grid-template-columns:1fr;padding-top:28px}.head .price,.head .was{text-align:left}
  .cols{grid-template-columns:1fr;gap:0}.cols>div+div{margin-top:40px}
  .photos,.photos.n2,.photos.n3{grid-template-columns:1fr 1fr;grid-template-rows:auto;aspect-ratio:auto}
  .photos button:first-child,.photos.n3 button:first-child{grid-column:1/-1;grid-row:auto;aspect-ratio:3/2}
  .photos button:not(:first-child){aspect-ratio:3/2}.photos button:nth-child(n+4){display:none}
  .lb .stage{inset:56px 8px 64px}.lb .nav{top:auto;bottom:10px;transform:none;width:40px;height:40px}
  .controls select{flex:1 1 40%}#count{margin-left:0;width:100%}
  .tools{position:static}
  .tabrow{flex-direction:column-reverse;align-items:stretch;gap:12px}.tabs{gap:20px}.view{align-self:flex-end;margin-bottom:0}
  .row.hd{display:none}
  .row{grid-template-columns:84px 1fr auto;grid-template-areas:"t a p" "t m s";gap:2px 14px}
  .nothumb .row{grid-template-columns:1fr auto;grid-template-areas:"a p" "m s"}
  .row img,.row .ph{grid-area:t}.row .a{grid-area:a}.row .p{grid-area:p}.row .st{grid-area:s;text-align:right}
  .row .st .when{display:none}
  .row .m{grid-area:m;color:var(--muted);font-size:13px}.row .num{display:none}
}
@media (min-width:761px){.row .m{display:none}}
@media print{
  :root{--paper:#fff;--ink:#000;--muted:#555;--rule:#ccc}
  body{font-size:11px}.page{padding:0;max-width:none}.noprint{display:none!important}
  .head{padding-top:16px}.cols{gap:28px;margin-top:20px}section{margin-top:22px;break-inside:avoid}
  .remarks{font-size:13px}a{text-decoration:none}.photos .all{display:none}
  .tools,.more{display:none!important}.row[hidden]{display:grid}
}
`;

function page(title, body, desc = '', head = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${desc ? `<meta name="description" content="${esc(desc)}">` : ''}<meta name="robots" content="noindex">
${FONTS}${head}<style>${CSS}</style></head><body><div class="page">${body}</div></body></html>`;
}

const masthead = (right) => `<header class="mast"><a class="mark" href="index.html">Listing Register</a><span class="meta">${right}</span></header>`;

function rows(pairs) {
  const items = pairs.filter(([, v]) => v != null && v !== '' && v !== '—' && v !== false);
  return items.length ? `<dl>${items.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : '';
}

const popup = (l) => `<a class="pop" href="${esc(fileName(l))}"><b>${esc(addressText(l.streetAddress) ?? 'Address withheld')}</b>`
  + `<span>${esc(statusLabel(l.status))} · ${money(headlinePrice(l), l.currency)}${undisclosed(l) ? '†' : ''}${l.bedrooms != null ? ` · ${n(l.bedrooms)} bd` : ''}</span></a>`;

function gallery(photos, address) {
  if (!photos.length) return '';
  const shown = photos.slice(0, 5);
  const cls = shown.length < 4 ? ` n${shown.length}` : '';
  const tiles = shown.map((p, i) => `<button type="button" data-i="${i}" aria-label="Open photo ${i + 1} of ${photos.length}"><img src="${esc(p)}" alt="${i ? `Photo ${i + 1}` : `Photo of ${esc(address)}`}"${i ? ' loading="lazy"' : ''}></button>`).join('');
  return `<div class="photos${cls}" id="photos">${tiles}${photos.length > 1 ? `<button type="button" class="btn all noprint" data-i="0">All ${photos.length} photos</button>` : ''}</div>
  <dialog class="lb" id="lb" aria-label="Photos"><div class="bar"><b>${esc(address)}</b><button type="button" class="close" id="lbx">Close ✕</button></div>
    <div class="stage"><img id="lbi" alt=""></div>
    <button type="button" class="nav prev" id="lbp" aria-label="Previous photo">‹</button><button type="button" class="nav next" id="lbn" aria-label="Next photo">›</button>
    <div class="count" id="lbc"></div></dialog>
  <script>(()=>{const P=${json(photos)},d=document.getElementById('lb'),img=document.getElementById('lbi'),c=document.getElementById('lbc');let i=0;
  const show=k=>{i=(k+P.length)%P.length;img.src=P[i];img.alt='Photo '+(i+1);c.textContent=(i+1)+' / '+P.length;new Image().src=P[(i+1)%P.length]};
  document.getElementById('photos').addEventListener('click',e=>{const b=e.target.closest('[data-i]');if(!b)return;show(+b.dataset.i);d.showModal()});
  document.getElementById('lbp').onclick=()=>show(i-1);document.getElementById('lbn').onclick=()=>show(i+1);document.getElementById('lbx').onclick=()=>d.close();
  d.addEventListener('keydown',e=>{if(e.key==='ArrowLeft')show(i-1);if(e.key==='ArrowRight')show(i+1)});
  let x0=null;d.addEventListener('touchstart',e=>x0=e.touches[0].clientX,{passive:true});d.addEventListener('touchend',e=>{if(x0==null)return;const dx=e.changedTouches[0].clientX-x0;if(Math.abs(dx)>40)show(i+(dx<0?1:-1));x0=null});
  })();</script>`;
}

export function listingSheet(l, { comps = null, history = [], back = { href: 'index.html', label: 'All listings' } } = {}) {
  const photos = [...new Set(l.photos.map(safeUrl).filter(Boolean))];
  const loc = [l.city, l.stateOrProvince, l.postalCode].filter(Boolean).join(', ');
  const price = headlinePrice(l);
  const ppsf = ppsfOf(l);
  const address = addressText(l.streetAddress) ?? 'Address withheld';

  const property = rows([
    ['Property type', typeLabel(l.propertyType)], ['Building', l.buildingType], ['Bedrooms', l.bedrooms != null && n(l.bedrooms)],
    ['Bathrooms', l.bathrooms != null && n(l.bathrooms)], ['Interior', l.livingAreaSqft && n(l.livingAreaSqft, ' sq ft')],
    ['Lot', l.lotSizeSqft && n(l.lotSizeSqft, ' sq ft')], ['Year built', l.yearBuilt], ['Heating', l.heating], ['Parking', l.parking],
  ]);
  const financial = rows([
    [l.transactionType === 'Lease' ? 'Rent' : 'List price', l.listPrice && money(l.listPrice, l.currency)],
    ['Sold price', l.soldPrice ? money(l.soldPrice, l.currency) : undisclosed(l) && 'Not disclosed'], ['Sold', l.soldDate && date(l.soldDate)],
    ['Price per sq ft', ppsf && money(ppsf, l.currency)], [l.country === 'CA' ? 'Maintenance' : 'HOA', l.hoaFee && `${money(l.hoaFee, l.currency)} / mo`],
    ['Property tax', l.taxAnnual && `${money(l.taxAnnual, l.currency)} / yr`], ['Days on market', l.daysOnMarket != null && n(l.daysOnMarket)],
  ]);
  const listing = rows([
    ['MLS® number', l.mlsNumber], ['Board', l.board], ['Source', SOURCE_LABEL[l.source] ?? l.source], ['Last updated', l.lastUpdated && date(l.lastUpdated)],
  ]);

  const s = comps?.summary;
  const vsComps = s?.medianPricePerSqft && ppsf && l.status !== 'Sold'
    ? (() => { const d = (ppsf / s.medianPricePerSqft - 1) * 100; return `<p class="vs">Asking ${money(ppsf, l.currency)} / sq ft is <b>${Math.abs(d).toFixed(0)}% ${d >= 0 ? 'above' : 'below'}</b> the comps' median.</p>`; })()
    : '';
  const compsHtml = comps?.comps?.length ? `<section><h2>Comparable sales</h2>
    <div class="figures">
      <div class="key"><span class="eyebrow">Indicated value</span><b>${money(s.estimatedValue, l.currency)}</b></div>
      <div><span class="eyebrow">Median sale</span><b>${money(s.medianPrice, l.currency)}</b></div>
      <div><span class="eyebrow">Median / sq ft</span><b>${s.medianPricePerSqft ? money(s.medianPricePerSqft, l.currency) : '—'}</b></div>
      <div><span class="eyebrow">Range</span><b>${compact(s.minPrice)}–${compact(s.maxPrice)}</b></div>
    </div>${vsComps}
    <div class="scroll"><table><thead><tr><th>Address</th><th class="r">Price</th><th>Sold</th><th class="r">Bd / Ba</th><th class="r">Sq ft</th><th class="r">$ / sq ft</th><th class="r">Dist.</th></tr></thead><tbody>
    ${comps.comps.map((c) => `<tr><td><a href="${esc(fileName(c))}">${esc(addressText(c.streetAddress) ?? c.uid)}</a></td><td class="r">${money(c.price, c.currency)}${c.priceIsList ? '<sup>†</sup>' : ''}</td>
      <td>${c.status === 'Sold' ? date(c.soldDate) : esc(statusLabel(c.status))}</td><td class="r">${n(c.bedrooms)} / ${n(c.bathrooms)}</td><td class="r">${n(c.livingAreaSqft)}</td>
      <td class="r">${c.pricePerSqft ? money(c.pricePerSqft, c.currency) : '—'}</td><td class="r">${c.distanceKm} km</td></tr>`).join('')}
    </tbody></table></div>
    <p class="fine" style="margin-top:12px;padding:0;border:0">${s.count} sold ${s.count === 1 ? 'property' : 'properties'} within the search radius. Indicated value is median $/sq ft × subject interior area and is not an appraisal.${s.undisclosed ? ` <br>† Sale price not publicly disclosed (non-disclosure state); last list price used instead for ${s.undisclosed} of ${s.count}.` : ''}</p></section>` : '';

  const points = hasGeo(l) ? [
    { lat: l.latitude, lng: l.longitude, status: l.status, subject: true },
    ...(comps?.comps ?? []).filter(hasGeo).map((c) => ({ lat: c.latitude, lng: c.longitude, status: c.status, html: popup(c) })),
  ] : [];
  const mapHtml = points.length ? `<section class="noprint"><h2>Location</h2><div class="map" id="map" role="img" aria-label="Map of ${esc(address)}${points.length > 1 ? ' and comparable sales' : ''}"></div>
    ${points.length > 1 ? '<div class="legend"><span><i style="background:var(--accent);box-shadow:0 0 0 2px var(--ink)"></i>This property</span><span><i style="background:var(--sold)"></i>Comparable sale</span></div>' : ''}
    <script>${MAP_JS}addEventListener('load',()=>mlsMap(document.getElementById('map'),${json(points)}));</script></section>` : '';

  const historyHtml = history.length > 1 ? `<section><h2>Price &amp; status history</h2><table><thead><tr><th>Date</th><th>Event</th><th class="r">Price</th></tr></thead><tbody>
    ${history.map((h, i) => {
      const prev = history[i - 1];
      const event = i === 0 ? `Listed · ${statusLabel(h.status)}` : prev.status !== h.status ? statusLabel(h.status) : h.listPrice < prev.listPrice ? 'Price reduced' : 'Price changed';
      return `<tr><td>${date(h.observedAt)}</td><td>${esc(event)}</td><td class="r">${money(h.soldPrice ?? h.listPrice, l.currency)}</td></tr>`;
    }).join('')}</tbody></table></section>` : '';

  const agentHtml = l.agentName || l.brokerage ? `<section class="agent"><h2>Presented by</h2>
    ${l.agentName ? `<p class="name">${esc(titleCase(l.agentName))}</p>` : ''}${l.brokerage ? `<p>${esc(l.brokerage)}</p>` : ''}${l.agentPhone ? `<p>${esc(l.agentPhone)}</p>` : ''}</section>` : '';

  const was = undisclosed(l) ? '<span class="was">† Last list price · sale price not disclosed</span>'
    : l.status === 'Sold' && l.soldPrice && l.listPrice && l.listPrice !== l.soldPrice ? `<span class="was">Listed at ${money(l.listPrice, l.currency)}</span>` : '';

  const body = `${masthead(`<a class="noprint" href="${esc(back.href)}">← ${esc(back.label)}</a>`)}
  <div class="head">
    <div>
      <div class="eyebrow"><span class="status ${esc(l.status)}">${esc(statusLabel(l.status))}</span>${l.status === 'Sold' && l.soldDate ? ` ${esc(date(l.soldDate))}` : ''}${l.mlsNumber ? `<span class="dot">·</span>MLS® ${esc(l.mlsNumber)}` : ''}</div>
      <h1>${esc(address)}</h1>
      <div class="loc">${esc(loc)}</div>
    </div>
    <div><div class="price">${priceText(l)}</div>${was}</div>
    <div class="sum">${summaryLine(l)}</div>
  </div>
  ${gallery(photos, address)}
  <div class="cols">
    <div>
      ${l.description ? `<section><h2>Remarks</h2><p class="remarks">${esc(l.description)}</p></section>` : ''}
      ${compsHtml}
      ${mapHtml}
      ${historyHtml}
    </div>
    <div>
      ${property ? `<section><h2>Property</h2>${property}</section>` : ''}
      ${financial ? `<section><h2>Financial</h2>${financial}</section>` : ''}
      ${agentHtml}
      <section><h2>Listing</h2>${listing}
        ${safeUrl(l.listingUrl) ? `<p class="src noprint"><a href="${esc(l.listingUrl)}" target="_blank" rel="noopener">View on ${esc(SOURCE_LABEL[l.source] ?? 'source site')} ↗</a></p>` : ''}</section>
    </div>
  </div>
  <p class="fine">Compiled ${date(new Date())} from publicly available listing data. Information is believed reliable but not guaranteed and should be verified with the listing brokerage. MLS® and REALTOR® are trademarks of CREA and NAR.</p>`;
  return page(`${address} — ${money(price, l.currency)}`, body, `${statusLabel(l.status)}: ${address}, ${loc}`, points.length ? LEAFLET_CSS + LEAFLET_JS : '');
}

function marketStats(listings) {
  const cur = listings[0]?.currency ?? 'USD';
  const active = listings.filter((l) => l.status === 'Active');
  const sold = listings.filter((l) => l.status === 'Sold');
  // Ignore impossible sale dates in scraped data (before 2000 or in the future), which would
  // otherwise turn "sold over N days" into hundreds of thousands of days.
  const soldDates = sold.map((l) => l.soldDate).filter((d) => d && d >= '2000' && Date.parse(d) <= Date.now() + 864e5).sort();
  const days = soldDates.length ? Math.max(1, Math.round((Date.parse(soldDates.at(-1)) - Date.parse(soldDates[0])) / 864e5)) : null;
  const hidden = sold.filter(undisclosed).length;
  const cells = [
    ['For sale', n(active.length), `${n(listings.filter((l) => l.status === 'Pending').length)} pending`],
    ['Median asking', compact(median(active.map((l) => l.listPrice))), `${money(median(active.map(ppsfOf)), cur)} / sq ft`],
    ['Sold', n(sold.length), days ? `over ${days} days` : ''],
    [hidden > sold.length / 2 ? 'Median sold (list†)' : 'Median sold', compact(median(sold.map(headlinePrice))), `${money(median(sold.map(ppsfOf)), cur)} / sq ft`],
    ['Days on market', n(median(active.map((l) => l.daysOnMarket))), 'median, for sale'],
  ];
  return { html: `<div class="stats">${cells.map(([k, v, sub]) => `<div><span class="eyebrow">${k}</span><b>${v}</b><span class="sub">${sub}</span></div>`).join('')}</div>`, hidden, sold: sold.length };
}

export function indexPage(listings, { title: forcedTitle, back } = {}) {
  const anyPhotos = listings.some((l) => safeUrl(l.photos[0]));
  const PAGE = 60;
  const items = listings.map((l) => {
    const img = safeUrl(l.photos[0]);
    const address = addressText(l.streetAddress) ?? 'Address withheld';
    const text = [address, l.city, l.stateOrProvince, l.postalCode, l.mlsNumber, typeLabel(l.propertyType)].filter(Boolean).join(' ').toLowerCase();
    const ppsf = ppsfOf(l);
    const when = l.status === 'Sold' ? shortDate(l.soldDate) : l.daysOnMarket != null ? `${n(l.daysOnMarket)} day${l.daysOnMarket === 1 ? '' : 's'} on market` : '';
    const data = {
      text, status: l.status, country: l.country, price: headlinePrice(l) ?? '', beds: l.bedrooms ?? '', type: typeLabel(l.propertyType) ?? '',
      sqft: l.livingAreaSqft ?? '', ppsf: ppsf ? Math.round(ppsf) : '', date: (l.status === 'Sold' ? l.soldDate : l.lastUpdated) ?? '',
      lat: l.latitude ?? '', lng: l.longitude ?? '',
    };
    return `<a class="row" href="${esc(fileName(l))}" ${Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>
      ${anyPhotos ? (img ? `<img src="${esc(img)}" alt="" loading="lazy">` : '<span class="ph"></span>') : ''}
      <span class="a"><span class="addr">${esc(address)}</span><span class="city">${esc([l.city, l.stateOrProvince].filter(Boolean).join(', '))}${l.propertyType ? ` · ${esc(typeLabel(l.propertyType))}` : ''}</span></span>
      <span class="eyebrow st"><span class="status ${esc(l.status)}">${esc(statusLabel(l.status))}</span>${when ? `<span class="when">${esc(when)}</span>` : ''}</span>
      <span class="num">${n(l.bedrooms)}</span><span class="num">${n(l.bathrooms)}</span><span class="num">${n(l.livingAreaSqft)}</span>
      <span class="num">${ppsf ? money(ppsf, l.currency) : '—'}</span>
      <span class="p">${priceText(l)}</span>
      <span class="m">${summaryLine(l)}</span></a>`;
  }).join('');

  const countries = [...new Set(listings.map((l) => l.country))].sort();
  const places = Object.entries(listings.reduce((m, l) => { const k = [l.city, l.stateOrProvince].filter(Boolean).join(', '); if (k) m[k] = (m[k] ?? 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]);
  const title = forcedTitle ?? (places.length && places[0][1] / listings.length > 0.6 ? places[0][0] : 'Listings');
  const counts = listings.reduce((m, l) => { m[l.status] = (m[l.status] ?? 0) + 1; return m; }, {});
  const tabs = [['', 'All', listings.length], ...['Active', 'Pending', 'Sold', 'ForRent'].filter((s) => counts[s]).map((s) => [s, statusLabel(s), counts[s]])];
  const types = [...new Set(listings.map((l) => typeLabel(l.propertyType)).filter(Boolean))].sort();
  const stats = marketStats(listings);
  const geo = listings.some(hasGeo);

  const body = `${masthead(back ? `<a class="noprint" href="${esc(back.href)}">← ${esc(back.label)}</a>` : `Updated ${date(new Date())}`)}
  <div class="intro">
    <div class="eyebrow">Market register${back ? ` · updated ${date(new Date())}` : ''}</div>
    <h1>${esc(title)}</h1>
  </div>
  ${stats.html}
  <div class="tools noprint">
    <div class="tabrow">
      <div class="tabs" role="group" aria-label="Status">${tabs.map(([v, label, c], i) => `<button type="button" data-st="${v}" aria-pressed="${i === 0}">${label}<i>${c}</i></button>`).join('')}</div>
      ${geo ? '<div class="view" role="group" aria-label="View"><button type="button" data-view="list" aria-pressed="true">List</button><button type="button" data-view="map" aria-pressed="false">Map</button></div>' : ''}
    </div>
    <div class="controls">
      <input id="q" type="search" placeholder="Search address, ZIP or MLS®" aria-label="Search listings">
      <select id="beds" aria-label="Bedrooms"><option value="">Any beds</option>${[1, 2, 3, 4, 5].map((b) => `<option value="${b}">${b}+ beds</option>`).join('')}</select>
      <select id="price" aria-label="Price"><option value="">Any price</option><option value="0-500000">Under $500k</option><option value="500000-1000000">$500k–$1M</option><option value="1000000-2000000">$1M–$2M</option><option value="2000000-">$2M+</option></select>
      ${types.length > 1 ? `<select id="type" aria-label="Property type"><option value="">All types</option>${types.map((t) => `<option>${esc(t)}</option>`).join('')}</select>` : ''}
      ${countries.length > 1 ? `<select id="co" aria-label="Country"><option value="">All regions</option>${countries.map((c) => `<option value="${c}">${c === 'CA' ? 'Canada' : c === 'US' ? 'United States' : c}</option>`).join('')}</select>` : ''}
      <select id="so" aria-label="Sort"><option value="date">Most recent</option><option value="price-asc">Price, low to high</option><option value="price-desc">Price, high to low</option><option value="ppsf-asc">$ / sq ft, low to high</option><option value="sqft-desc">Largest first</option></select>
      <button type="button" class="reset" id="reset" hidden>Clear filters</button>
      <span id="count" aria-live="polite"></span>
    </div>
  </div>
  <div id="listview">
    <div class="reg${anyPhotos ? '' : ' nothumb'}">
      <div class="row hd">${anyPhotos ? '<span></span>' : ''}<span>Address</span><span>Status</span><span class="num">Beds</span><span class="num">Baths</span><span class="num">Sq ft</span><span class="num">$ / sq ft</span><span class="r">Price</span></div>
      <div id="g">${items}</div>
      <p class="empty" id="none">No listings match these filters. <button type="button" class="reset" onclick="document.getElementById('reset').click()">Clear filters</button></p>
    </div>
    <div class="more noprint"><button type="button" class="btn" id="more">Show more</button></div>
  </div>
  ${geo ? '<div id="mapview" class="noprint"><div class="map" id="map" role="region" aria-label="Map of listings"></div><div class="legend"><span><i style="background:var(--accent)"></i>For sale</span><span><i style="background:var(--pending)"></i>Pending</span><span><i style="background:var(--sold)"></i>Sold</span></div></div>' : ''}
  <p class="fine">Compiled from publicly available listing data. Information is believed reliable but not guaranteed.${stats.hidden ? ` † ${stats.hidden} of ${stats.sold} sold properties are in a non-disclosure state; the price shown is the last list price, not the sale price.` : ''} MLS® and REALTOR® are trademarks of CREA and NAR.</p>
  ${geo ? `<script>${MAP_JS}</script>` : ''}
  <script>
  (()=>{const $=id=>document.getElementById(id),g=$('g'),rows=[...g.children],PAGE=${PAGE},TOTAL=${listings.length};
  const st={status:'',limit:PAGE,view:'list'};let mapApi=null;
  const sel=['q','beds','price','type','co','so'].map($).filter(Boolean);
  const num=v=>v===''?null:+v;
  function match(e){const d=e.dataset,t=$('q').value.trim().toLowerCase(),b=$('beds').value,p=$('price').value,ty=$('type')?$('type').value:'',co=$('co')?$('co').value:'';
    if(st.status&&d.status!==st.status)return false;if(t&&!d.text.includes(t))return false;if(b&&!(num(d.beds)>=+b))return false;
    if(p){const[lo,hi]=p.split('-'),pr=num(d.price);if(pr==null||pr<+lo||(hi&&pr>=+hi))return false}
    if(ty&&d.type!==ty)return false;if(co&&d.country!==co)return false;return true}
  function sorter(){const [k,dir='desc']=$('so').value.split('-'),s=dir==='asc'?1:-1;
    if(k==='date')return(a,b)=>(b.dataset.date||'').localeCompare(a.dataset.date||'');
    return(a,b)=>{const x=num(a.dataset[k]),y=num(b.dataset[k]);if(x==null)return 1;if(y==null)return -1;return s*(x-y)}}
  function apply(keepLimit){if(!keepLimit)st.limit=PAGE;
    const hits=rows.filter(match).sort(sorter());const set=new Set(hits);
    rows.forEach(e=>e.hidden=true);hits.forEach((e,i)=>{g.appendChild(e);e.hidden=i>=st.limit});
    $('none').style.display=hits.length?'none':'block';
    $('more').parentElement.style.display=hits.length>st.limit?'flex':'none';
    $('more').textContent='Show '+Math.min(PAGE,hits.length-st.limit)+' more of '+(hits.length-st.limit);
    $('count').textContent=(hits.length===TOTAL?TOTAL+' properties':hits.length+' of '+TOTAL+' properties');
    const filtered=sel.some(e=>e.id!=='so'&&e.value)||st.status;$('reset').hidden=!filtered;
    if(mapApi){mapApi.markers.forEach((m,i)=>{const on=set.has(mapRows[i]);if(on&&!mapApi.layer.hasLayer(m))mapApi.layer.addLayer(m);if(!on&&mapApi.layer.hasLayer(m))mapApi.layer.removeLayer(m)})}
    const q=new URLSearchParams();if(st.status)q.set('status',st.status);sel.forEach(e=>{if(e.value&&!(e.id==='so'&&e.value==='date'))q.set(e.id,e.value)});if(st.view==='map')q.set('view','map');
    history.replaceState(null,'',q.toString()?'?'+q:location.pathname)}
  document.querySelectorAll('[data-st]').forEach(b=>b.addEventListener('click',()=>{st.status=b.dataset.st;document.querySelectorAll('[data-st]').forEach(x=>x.setAttribute('aria-pressed',x===b));apply()}));
  sel.forEach(e=>e.addEventListener('input',()=>apply()));
  $('more').addEventListener('click',()=>{st.limit+=PAGE;apply(true)});
  $('reset').addEventListener('click',()=>{sel.forEach(e=>e.value=e.id==='so'?'date':'');document.querySelector('[data-st=""]').click()});
  const mapRows=rows.filter(e=>e.dataset.lat!=='');
  function setView(v){st.view=v;document.body.classList.toggle('mapview',v==='map');document.querySelectorAll('[data-view]').forEach(x=>x.setAttribute('aria-pressed',x.dataset.view===v));
    if(v==='map'){if(!mapApi&&window.mlsMap){mapApi=mlsMap($('map'),mapRows.map(e=>({lat:+e.dataset.lat,lng:+e.dataset.lng,status:e.dataset.status,html:'<a class="pop" href="'+e.getAttribute('href')+'"><b>'+e.querySelector('.addr').textContent+'</b><span>'+e.querySelector('.status').textContent+' · '+e.querySelector('.p').textContent+'</span></a>'})))}
      if(mapApi)setTimeout(()=>mapApi.map.invalidateSize(),0)}apply(true)}
  document.querySelectorAll('[data-view]').forEach(b=>b.addEventListener('click',()=>setView(b.dataset.view)));
  const q=new URLSearchParams(location.search);sel.forEach(e=>{if(q.has(e.id))e.value=q.get(e.id)});
  const s0=q.get('status')||'';const tb=document.querySelector('[data-st="'+s0+'"]');if(tb){st.status=s0;document.querySelectorAll('[data-st]').forEach(x=>x.setAttribute('aria-pressed',x===tb))}
  if(q.get('view')==='map'&&$('map'))addEventListener('load',()=>setView('map'));
  apply(true);})();
  </script>`;
  return page(title === 'Listings' ? 'Listings' : `${title} listings`, body, `${listings.length} property listings`, geo ? LEAFLET_CSS + LEAFLET_JS : '');
}

export const STATE_NAMES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware',
  DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
  MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon',
  PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  ON: 'Ontario', BC: 'British Columbia', AB: 'Alberta', QC: 'Quebec', MB: 'Manitoba', SK: 'Saskatchewan', NS: 'Nova Scotia',
  NB: 'New Brunswick', NL: 'Newfoundland and Labrador', PE: 'Prince Edward Island', YT: 'Yukon', NT: 'Northwest Territories', NU: 'Nunavut',
};

export const statePageName = (code) => `state-${String(code || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.html`;

const DIR_CSS = `
.dir{border-top:1px solid var(--rule-strong);margin-top:28px}
.dir a.st{display:grid;grid-template-columns:minmax(0,2.2fr) repeat(4,minmax(0,1fr));gap:16px;align-items:baseline;padding:14px 4px;border-bottom:1px solid var(--rule);color:inherit;text-decoration:none}
.dir a.st[hidden]{display:none}
.cpanel[hidden]{display:none}
.dir a.st:hover{background:color-mix(in srgb,var(--accent) 6%,transparent)}
.dir .hd{display:grid;grid-template-columns:minmax(0,2.2fr) repeat(4,minmax(0,1fr));gap:16px;padding:10px 4px;border-bottom:1px solid var(--rule)}
.dir b{font:600 19px/1.2 var(--serif)}.dir small{display:block;color:var(--muted);font-size:13px;margin-top:3px}
.dir .num{text-align:right;font-variant-numeric:tabular-nums}
.dirtools{display:flex;gap:12px;align-items:center;margin-top:26px}
.dirtools input{flex:1;max-width:360px;font:inherit;font-size:14px;color:var(--ink);background:var(--field);border:1px solid var(--rule);border-radius:2px;padding:7px 10px;height:38px}
.dirtools input:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:transparent}
.dirtools #count{color:var(--muted);font-size:13.5px}
@media (max-width:720px){.dir a.st,.dir .hd{grid-template-columns:minmax(0,1.6fr) repeat(2,minmax(0,1fr))}.dir .wide{display:none}}
`;

const COUNTRY = { US: { name: 'United States', unit: 'states', label: 'State' }, CA: { name: 'Canada', unit: 'provinces', label: 'Province' } };

/**
 * Landing page with one tab per country (United States, Canada). Each tab lists that country's
 * states or provinces, linking to their registers. A country with no listings shows an empty tab.
 */
export function directoryPage(groups, { countries = ['US', 'CA'], top = '' } = {}) {
  const countryOf = (g) => g.country ?? g.listings[0]?.country ?? 'US';
  const codes = [...new Set([...countries, ...groups.map(countryOf)])];
  const all = groups.flatMap((g) => g.listings);
  const panel = (cc, i) => {
    const meta = COUNTRY[cc] ?? { name: cc, unit: 'regions', label: 'Region' };
    const gs = groups.filter((g) => countryOf(g) === cc);
    const ls = gs.flatMap((g) => g.listings);
    if (!ls.length) {
      return `<section class="cpanel" id="p-${cc}" role="tabpanel" aria-labelledby="t-${cc}"${i ? ' hidden' : ''}>
      <div class="intro"><div class="eyebrow">Market register</div><h1>${esc(meta.name)}</h1></div>
      <p class="empty" style="display:block">No ${esc(meta.name)} listings yet.</p></section>`;
    }
    const stats = marketStats(ls);
    const rowsHtml = gs.map((g) => {
      const active = g.listings.filter((l) => l.status === 'Active');
      const sold = g.listings.filter((l) => l.status === 'Sold');
      const cities = Object.entries(g.listings.reduce((m, l) => { if (l.city) m[l.city] = (m[l.city] ?? 0) + 1; return m; }, {}))
        .sort((x, y) => y[1] - x[1]).slice(0, 3).map(([c]) => c);
      const text = [g.name, g.code, ...cities].join(' ').toLowerCase();
      return `<a class="st" href="${esc(g.href)}" data-text="${esc(text)}"><span><b>${esc(g.name)}</b><small>${esc(cities.join(' · ') || '—')}</small></span>
        <span class="num">${n(active.length)}</span><span class="num">${n(sold.length)}</span>
        <span class="num wide">${compact(median(active.map((l) => l.listPrice)))}</span><span class="num wide">${compact(median(sold.map(headlinePrice)))}</span></a>`;
    }).join('');
    return `<section class="cpanel" id="p-${cc}" role="tabpanel" aria-labelledby="t-${cc}"${i ? ' hidden' : ''}>
    <div class="intro"><div class="eyebrow">Market register · ${n(gs.length)} ${meta.unit} · ${n(ls.length)} properties</div><h1>${esc(meta.name)}</h1></div>
    ${stats.html}
    <div class="dirtools noprint"><input type="search" class="dq" placeholder="Search ${meta.label.toLowerCase()} or city" aria-label="Search ${meta.unit} and cities"><span class="dc" aria-live="polite"></span></div>
    <div class="dir">
      <div class="hd eyebrow"><span>${meta.label}</span><span class="num">For sale</span><span class="num">Sold</span><span class="num wide">Median asking</span><span class="num wide">Median sold</span></div>
      <div class="dg">${rowsHtml}</div>
    </div>
    ${stats.hidden ? '<p class="fine">Some sold properties are in non-disclosure states; their price is the last list price.</p>' : ''}</section>`;
  };
  const count = (cc) => groups.filter((g) => countryOf(g) === cc).reduce((k, g) => k + g.listings.length, 0);
  const body = `${masthead(`Updated ${date(new Date())}`)}
  <style>${DIR_CSS}</style>
  ${top}
  <div class="tools noprint" style="margin-top:22px"><div class="tabrow"><div class="tabs" role="tablist" aria-label="Country">${codes.map((cc, i) => `<button type="button" role="tab" id="t-${cc}" data-co="${cc}" aria-controls="p-${cc}" aria-pressed="${i === 0}" aria-selected="${i === 0}">${esc(COUNTRY[cc]?.name ?? cc)}<i>${n(count(cc))}</i></button>`).join('')}</div></div></div>
  ${codes.map(panel).join('')}
  <p class="fine">Compiled from publicly available listing data. Each state or province covers its largest market and nearby listings, not the whole region. Information is believed reliable but not guaranteed. MLS® and REALTOR® are trademarks of CREA and NAR.</p>
  <script>(()=>{const tabs=[...document.querySelectorAll('[data-co]')],panels=[...document.querySelectorAll('.cpanel')];
  const show=cc=>{tabs.forEach(t=>{const on=t.dataset.co===cc;t.setAttribute('aria-pressed',on);t.setAttribute('aria-selected',on)});panels.forEach(p=>p.hidden=p.id!=='p-'+cc);
    history.replaceState(null,'',cc===tabs[0].dataset.co?location.pathname:'?country='+cc.toLowerCase())};
  tabs.forEach(t=>t.addEventListener('click',()=>show(t.dataset.co)));
  panels.forEach(p=>{const q=p.querySelector('.dq');if(!q)return;const rows=[...p.querySelectorAll('.dg a')],c=p.querySelector('.dc'),unit=p.querySelector('.hd span').textContent.toLowerCase()==="province"?"provinces":"states";
    const apply=()=>{const t=q.value.trim().toLowerCase();let k=0;rows.forEach(r=>{const on=!t||r.dataset.text.includes(t);r.hidden=!on;if(on)k++});c.textContent=k===rows.length?rows.length+' '+unit:k+' of '+rows.length+' '+unit};
    q.addEventListener('input',apply);apply()});
  const want=(new URLSearchParams(location.search).get('country')||'').toUpperCase();if(tabs.some(t=>t.dataset.co===want))show(want)})();</script>`;
  return page('Listings · United States and Canada', body, `${all.length} property listings across ${groups.length} states and provinces`);
}

// Shared with the data-driven site (src/generate/site.js).
export { page as pageShell, masthead, marketStats, MAP_JS, LEAFLET_CSS, LEAFLET_JS, addressText, typeLabel, esc, json, compact, n as fmtNum, date as fmtDate, median, headlinePrice };
