// Data-driven static site for large listing sets (100,000+ listings). One HTML file per listing
// does not fit a static host (Vercel Hobby: 15,000 files, 100 MB per CLI upload), so this writes:
//   index.html           list of states (directoryPage)
//   state-xx.html        register shell; rows are rendered in the browser from data/xx.json
//   data/xx.json         compact rows for that state (no raw payloads, first photo only)
//   listing.html         one page that renders any listing: listing.html?s=xx&id=<uid>
// Everything scraped is escaped in the browser before it reaches the DOM; only http(s) URLs are used.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  directoryPage, STATE_NAMES, pageShell, masthead, marketStats, MAP_JS, LEAFLET_CSS, LEAFLET_JS,
  addressText, typeLabel, esc, json, fmtDate,
} from './sheet.js';

/** Column order of every row in data/xx.json. Kept short: it is repeated for every listing. */
export const FIELDS = ['uid', 'st', 'lp', 'sp', 'sd', 'addr', 'city', 'zip', 'lat', 'lng', 'bd', 'ba', 'sqft', 'lot', 'yr', 'dom',
  'hoa', 'tax', 'type', 'photo', 'url', 'agent', 'brok', 'mls', 'upd', 'desc'];
const STATUS_CODE = { Active: 'A', Pending: 'P', Sold: 'S', ForRent: 'R', Leased: 'L', Unknown: 'U' };
const https = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null);
const round = (v, d = 0) => (v == null || !Number.isFinite(+v) ? null : Math.round(+v * 10 ** d) / 10 ** d);
const day = (v) => (v ? String(v).slice(0, 10) : null);

/** Page/data name for a state or province. Canadian provinces get a ca- prefix so they never clash with US codes (CA = California). */
export const stateSlug = (code, country = 'US') => `${country === 'CA' ? 'ca-' : ''}${String(code || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

// ---------- compact encoding (keeps the whole site under the host's upload cap) ----------
// Links: most share a start and an end, so a link is stored as "<book index>~<middle>" and rebuilt in
// the browser (anything else is stored as-is). Repeated names (city, type, brokerage, agent) are
// stored once per state file and referenced by number.
export const URL_BOOK = [
  ['https://ap.rdcpix.com/', 'od-w480_h360_x2.webp?w=1080&q=75'],
  ['https://ap.rdcpix.com/', ''],
  ['https://nh.rdcpix.com/', 'od-w480_h360_x2.webp?w=1080&q=75'],
  ['https://nh.rdcpix.com/', ''],
  ['https://www.realtor.com/realestateandhomes-detail/', ''],
  ['https://cdn.realtor.ca/listings/', '_1.jpg'],
  ['https://cdn.realtor.ca/', ''],
  ['https://www.realtor.ca/real-estate/', ''],
];
export function encodeUrl(u) {
  if (typeof u !== 'string') return u;
  for (let k = 0; k < URL_BOOK.length; k++) {
    const [p, x] = URL_BOOK[k];
    if (u.startsWith(p) && u.endsWith(x) && u.length >= p.length + x.length) return k + '~' + u.slice(p.length, u.length - x.length);
  }
  return u;
}
export function decodeUrl(v) {
  const m = typeof v === 'string' ? /^(\d+)~/.exec(v) : null;
  return m && URL_BOOK[+m[1]] ? URL_BOOK[+m[1]][0] + v.slice(m[0].length) + URL_BOOK[+m[1]][1] : v;
}
export const DICT_FIELDS = ['city', 'type', 'brok', 'agent'];

/** Rows for one state file: links shortened, repeated names replaced by indexes into dicts. */
export function encodeRows(rows) {
  const dicts = {}; const idx = {};
  for (const k of DICT_FIELDS) { dicts[k] = []; idx[k] = new Map(); }
  const at = Object.fromEntries(FIELDS.map((k, i) => [k, i]));
  const out = rows.map((row0) => {
    const o = row0.slice();
    o[at.photo] = encodeUrl(o[at.photo]); o[at.url] = encodeUrl(o[at.url]);
    for (const k of DICT_FIELDS) {
      const v = o[at[k]]; if (v == null) continue;
      if (!idx[k].has(v)) { idx[k].set(v, dicts[k].length); dicts[k].push(v); }
      o[at[k]] = idx[k].get(v);
    }
    return o;
  });
  return { dicts, rows: out };
}

function row(l, descCap) {
  const desc = descCap && l.description ? String(l.description).replace(/\s+/g, ' ').trim() : null;
  return [
    l.uid, STATUS_CODE[l.status] ?? 'U', round(l.listPrice), round(l.soldPrice), day(l.soldDate),
    addressText(l.streetAddress) ?? null, l.city ?? null, l.postalCode ?? null, round(l.latitude, 5), round(l.longitude, 5),
    round(l.bedrooms, 1), round(l.bathrooms, 1), round(l.livingAreaSqft), round(l.lotSizeSqft), round(l.yearBuilt), round(l.daysOnMarket),
    round(l.hoaFee), round(l.taxAnnual), typeLabel(l.propertyType) ?? null, https(l.photos?.[0]), https(l.listingUrl),
    l.agentName ?? null, l.brokerage ?? null, l.mlsNumber ?? null, day(l.lastUpdated),
    desc ? (desc.length > descCap ? `${desc.slice(0, descCap - 1)}…` : desc) : null,
  ].map((v) => (v === undefined ? null : v));
}

// ---------- browser code shared by the state page and the listing page ----------
const CLIENT_LIB = `
const F=${json(FIELDS)},I=Object.fromEntries(F.map((k,i)=>[k,i]));
const LABEL={A:'For sale',P:'Pending',S:'Sold',R:'For lease',L:'Leased',U:'Status unknown'},CLS={A:'Active',P:'Pending',S:'Sold',R:'ForRent',L:'Leased',U:'Unknown'};
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const url=u=>typeof u==='string'&&/^https?:\\/\\//i.test(u)?u:null;
let CUR='USD';const money=v=>v==null?'—':new Intl.NumberFormat(CUR==='CAD'?'en-CA':'en-US',{style:'currency',currency:CUR,maximumFractionDigits:0}).format(v);
const num=v=>v==null?'—':Number(v).toLocaleString('en-US');
const fdate=v=>v?new Date(v).toLocaleDateString('en-US',{year:'numeric',month:'short',day:'numeric',timeZone:'UTC'}):'—';
const obj=r=>Object.fromEntries(F.map((k,i)=>[k,r[i]]));
const price=o=>o.st==='S'&&o.sp?o.sp:o.lp;
const hidden=o=>o.st==='S'&&o.sp==null&&o.lp!=null;
const ppsf=o=>price(o)&&o.sqft?price(o)/o.sqft:null;
const link=(s,o)=>'listing.html?s='+encodeURIComponent(s)+'&id='+encodeURIComponent(o.uid);
const km=(a,b)=>{const R=6371,t=x=>x*Math.PI/180,dl=t(b.lat-a.lat),dn=t(b.lng-a.lng),h=Math.sin(dl/2)**2+Math.cos(t(a.lat))*Math.cos(t(b.lat))*Math.sin(dn/2)**2;return 2*R*Math.asin(Math.sqrt(h))};
// Saved homes live in this browser only (localStorage); every read and write is guarded.
const SAVE_KEY='mls-saved-v1';
function loadSaved(){try{const v=JSON.parse(localStorage.getItem(SAVE_KEY)||'{}');return v&&typeof v==='object'?v:{}}catch(e){return {}}}
function storeSaved(m){try{localStorage.setItem(SAVE_KEY,JSON.stringify(m))}catch(e){}}
function toggleSave(s,o){const m=loadSaved();if(m[o.uid])delete m[o.uid];else m[o.uid]={s,uid:o.uid,addr:o.addr,city:o.city,zip:o.zip,price:price(o),st:o.st,photo:o.photo,cur:CUR,at:Date.now()};storeSaved(m);return !!m[o.uid]}
const heart=(o,on)=>'<span class="heart'+(on?' on':'')+'" role="button" tabindex="0" data-save="'+esc(o.uid)+'" aria-pressed="'+!!on+'" aria-label="'+(on?'Remove from saved':'Save this home')+'" title="'+(on?'Saved':'Save')+'">'+(on?'\u2665':'\u2661')+'</span>';
const median=xs=>{const s=xs.filter(x=>x!=null&&isFinite(x)).sort((a,b)=>a-b);if(!s.length)return null;const m=s.length>>1;return s.length%2?s[m]:(s[m-1]+s[m])/2};
async function loadState(s){const r=await fetch('data/'+encodeURIComponent(s)+'.json');if(!r.ok)throw new Error('HTTP '+r.status);const d=await r.json();CUR=d.country==='CA'?'CAD':'USD';
  // undo the compact encoding: links rebuilt from urlBook, names looked up in dicts
  const B=d.urlBook||[],du=v=>{const m=typeof v==='string'?/^(\\d+)~/.exec(v):null;return m&&B[+m[1]]?B[+m[1]][0]+v.slice(m[0].length)+B[+m[1]][1]:v};
  const D=d.dicts||{},dk=Object.keys(D).map(k=>[d.fields.indexOf(k),D[k]]).filter(([i])=>i>=0),P=d.fields.indexOf('photo'),U=d.fields.indexOf('url');
  for(const row of d.rows){row[P]=du(row[P]);row[U]=du(row[U]);for(const[i,t]of dk)if(typeof row[i]==='number')row[i]=t[row[i]]}
  return d}
`;

// Pins group into numbered clusters when zoomed out (Leaflet.markercluster, same CDN as Leaflet).
const CLUSTER_ASSETS = '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/MarkerCluster.css">'
  + '<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet.markercluster/1.5.3/leaflet.markercluster.js"></script>';

const EXPLORE_CSS = `
.clu{display:grid;place-items:center;border-radius:50%;background:color-mix(in srgb,var(--accent) 88%,transparent);color:var(--paper);font:600 12px/1 system-ui,sans-serif;box-shadow:0 0 0 5px color-mix(in srgb,var(--accent) 28%,transparent);cursor:pointer}
.clu.m{font-size:13px}.clu.l{font-size:14px}
.clu.hot{background:var(--ink);box-shadow:0 0 0 5px color-mix(in srgb,var(--ink) 30%,transparent)}
.page{max-width:1400px}
.xbar{position:sticky;top:0;z-index:5;background:var(--paper);padding:12px 0 10px;border-bottom:1px solid var(--rule)}
.xbar .controls{margin-top:8px}
.xbar .tabrow{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.explore{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:20px;margin-top:16px}
.xmap{position:sticky;top:var(--xbar-h,120px);height:calc(100vh - var(--xbar-h,120px) - 16px);min-height:420px;display:flex;flex-direction:column}
.xmap .map{flex:1;height:auto}
.xlist{min-width:0}
.xlist .row{grid-template-columns:72px minmax(0,1fr) auto;row-gap:2px}
.xlist .row .num,.xlist .row .st .when{display:none}
.xlist .row img,.xlist .row .ph{width:72px;height:54px;object-fit:cover;grid-row:span 2}
.xlist .row .p{text-align:right}
.xlist .row .m{grid-column:2/4}
.xhead{display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding:0 0 8px;border-bottom:1px solid var(--rule-strong);font-size:13.5px;color:var(--muted)}
.xhead label{display:flex;gap:6px;align-items:center;cursor:pointer;white-space:nowrap}
.mpop{display:grid;grid-template-columns:96px 1fr;gap:10px;align-items:start;min-width:250px;color:inherit;text-decoration:none}
.mpop img,.mpop .ph{width:96px;height:72px;object-fit:cover;background:var(--rule);display:block}
.mpop b{display:block;font-size:15px}.mpop span{display:block;font-size:12.5px;color:var(--muted)}.mpop em{font-style:normal;font-size:12.5px;text-decoration:underline;color:var(--accent);display:block;margin-top:4px}
.vswitch{display:none}
.heart{display:inline-grid;place-items:center;width:30px;height:30px;margin-left:6px;border-radius:50%;font-size:18px;line-height:1;color:var(--muted);cursor:pointer;vertical-align:middle;user-select:none}
.heart:hover,.heart:focus-visible{background:color-mix(in srgb,var(--accent) 12%,transparent);color:var(--accent);outline:none}
.heart.on{color:var(--sold)}
.xlist .row .p{display:flex;align-items:center;justify-content:flex-end}
@media (max-width:900px){
  .xbar{position:static}.explore{display:block}.vswitch{display:flex}
  .xmap{position:relative;top:0;height:62vh;min-height:360px}
  body.listmode .xmap{display:none}body:not(.listmode) .xlist{display:none}
}`;

function statePage(group, stats) {
  const slug = stateSlug(group.code, group.country);
  const home = group.country === 'CA' ? { href: 'index.html?country=ca', label: 'All provinces', area: 'province' } : { href: 'index.html', label: 'All states', area: 'state' };
  const body = `${masthead(`<a class="noprint" href="${home.href}">← ${home.label}</a>`)}
  <style>${EXPLORE_CSS}</style>
  <div class="intro" style="padding:22px 0 10px"><div class="eyebrow">Market register · updated ${fmtDate(new Date())}</div><h1>${esc(group.name)}</h1></div>
  <div class="xbar tools noprint" id="xbar">
    <div class="tabrow"><div class="tabs" role="group" aria-label="Status" id="tabs"></div>
      <div class="view vswitch" role="group" aria-label="View"><button type="button" data-view="map" aria-pressed="true">Map</button><button type="button" data-view="list" aria-pressed="false">List</button></div></div>
    <div class="controls">
      <input id="q" type="search" placeholder="Search address, city, ZIP or MLS® (the map jumps there)" aria-label="Search listings">
      <select id="beds" aria-label="Bedrooms"><option value="">Any beds</option>${[1, 2, 3, 4, 5].map((b) => `<option value="${b}">${b}+ beds</option>`).join('')}</select>
      <select id="baths" aria-label="Bathrooms"><option value="">Any baths</option>${[1, 2, 3, 4].map((b) => `<option value="${b}">${b}+ baths</option>`).join('')}</select>
      <select id="price" aria-label="Price"><option value="">Any price</option><option value="0-300000">Under $300k</option><option value="300000-500000">$300k–$500k</option><option value="500000-750000">$500k–$750k</option><option value="750000-1000000">$750k–$1M</option><option value="1000000-2000000">$1M–$2M</option><option value="2000000-">$2M+</option></select>
      <select id="type" aria-label="Property type"><option value="">All types</option></select>
      <select id="size" aria-label="Minimum size"><option value="">Any size</option>${[750, 1000, 1500, 2000, 3000].map((v) => `<option value="${v}">${v.toLocaleString('en-US')}+ sq ft</option>`).join('')}</select>
      <select id="built" aria-label="Year built"><option value="">Any year built</option><option value="2020-">Built 2020 or later</option><option value="2010-">Built 2010 or later</option><option value="2000-">Built 2000 or later</option><option value="1980-">Built 1980 or later</option><option value="-1950">Built before 1950</option></select>
      <select id="new" aria-label="Days on market"><option value="">Any time on market</option><option value="7">New this week</option><option value="30">Listed in the last 30 days</option></select>
      <select id="so" aria-label="Sort"><option value="date">Most recent</option><option value="price-asc">Price, low to high</option><option value="price-desc">Price, high to low</option><option value="ppsf-asc">$ / sq ft, low to high</option><option value="sqft-desc">Largest first</option></select>
      <button type="button" class="reset" id="reset" hidden>Clear filters</button>
      <span id="count" aria-live="polite">Loading listings…</span>
    </div>
  </div>
  <div class="explore">
    <div class="xmap"><div class="map" id="map" role="region" aria-label="Map of listings"></div>
      <div class="legend"><span><i style="background:var(--accent)"></i>For sale</span><span><i style="background:var(--pending)"></i>Pending</span><span><i style="background:var(--sold)"></i>Sold</span><span id="nogeo"></span></div></div>
    <div class="xlist">
      <div class="xhead"><span id="inview" aria-live="polite"></span><label><input type="checkbox" id="bound" checked> Only show what's on the map</label></div>
      <div class="reg"><div id="g"></div><p class="empty" id="none">No listings here match these filters. Zoom out, move the map or clear filters.</p></div>
      <div class="more noprint"><button type="button" class="btn" id="more">Show more</button></div>
    </div>
  </div>
  <h2 style="margin-top:36px">Market summary</h2>
  ${stats.html}
  <p class="fine">Compiled from publicly available listing data. Covers the ${home.area}'s largest market and nearby listings, not the whole ${home.area}. Information is believed reliable but not guaranteed.${stats.hidden ? ' † Some sold properties are in a non-disclosure state; the price shown is the last list price.' : ''} Map © OpenStreetMap contributors. MLS® and REALTOR® are trademarks of CREA and NAR.</p>
  <script>${CLIENT_LIB}
  (async()=>{const $=id=>document.getElementById(id),S=${json(slug)},PAGE=40;let all=[],hits=[],limit=PAGE,status='';
  const sel=['q','beds','baths','price','type','size','built','new','so'].map($);let saved=loadSaved();
  const setBarH=()=>document.documentElement.style.setProperty('--xbar-h',$('xbar').offsetHeight+'px');setBarH();addEventListener('resize',setBarH);
  // ---- map: one canvas layer, so tens of thousands of pins stay fast ----
  const css=getComputedStyle(document.documentElement),cv=k=>css.getPropertyValue(k).trim();
  const dark=matchMedia('(prefers-color-scheme: dark)').matches&&document.documentElement.dataset.theme!=='light'||document.documentElement.dataset.theme==='dark';
  const COL={A:cv('--accent'),P:cv('--pending'),S:cv('--sold'),R:cv('--muted'),L:cv('--muted'),U:cv('--muted')};
  const PIN={radius:6,weight:1,color:cv('--paper')},HOT={radius:10,weight:3,color:cv('--ink')};
  let map=null,layer=null,byUid=new Map(),hot=null;
  if(window.L){map=L.map('map',{preferCanvas:true,renderer:L.canvas({padding:.5,tolerance:8})});
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,className:dark?'tiles dark':'tiles',attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'}).addTo(map);
    layer=(L.markerClusterGroup?L.markerClusterGroup({chunkedLoading:true,showCoverageOnHover:false,spiderfyOnMaxZoom:true,maxClusterRadius:z=>z<12?80:50,disableClusteringAtZoom:17,
      iconCreateFunction:c=>{const n=c.getChildCount(),k=n<100?'':n<1000?' m':' l',d=n<100?30:n<1000?36:44;
        return L.divIcon({html:n>=1000?(Math.round(n/100)/10)+'k':String(n),className:'clu'+k,iconSize:L.point(d,d)})}}):L.layerGroup()).addTo(map);map.setView([39.5,-98.35],4)}
  else $('map').innerHTML='<p class="empty" style="display:block;padding:20px">The map could not load. The list still works.</p>';
  const geo=o=>o.lat!=null&&o.lng!=null;
  function popup(o){const img=url(o.photo);return '<a class="mpop" href="'+esc(link(S,o))+'">'+(img?'<img src="'+esc(img)+'" alt="">':'<span class="ph"></span>')
    +'<span><b>'+money(price(o))+(hidden(o)?'†':'')+'</b><span>'+LABEL[o.st]+'</span><span>'+esc(o.addr||'Address withheld')+'</span><span>'+[o.bd!=null&&num(o.bd)+' bd',o.ba!=null&&num(o.ba)+' ba',o.sqft&&num(o.sqft)+' sq ft'].filter(Boolean).join(' · ')+'</span><em>View details →</em></span></a>'}
  function drawMarkers(){if(!map)return;layer.clearLayers();byUid.clear();hot=null;const ms=[];
    for(const o of hits){if(!geo(o))continue;const m=L.circleMarker([o.lat,o.lng],{...PIN,fillColor:COL[o.st],fillOpacity:.9});
      m.on('click',()=>{m.bindPopup(popup(o),{maxWidth:340}).openPopup()});ms.push(m);byUid.set(o.uid,m)}
    layer.addLayers?layer.addLayers(ms):ms.forEach(m=>m.addTo(layer))}
  // Frames where most listings are: with many pins, the outer 8% on each side are ignored so a few
  // far-away listings do not zoom the map out to the whole state.
  function fitTo(list){if(!map)return;const g=list.filter(geo);if(!g.length)return;
    if(g.length<50)return map.fitBounds(L.latLngBounds(g.map(o=>[o.lat,o.lng])).pad(.04),{maxZoom:15});
    const q=(xs,p)=>xs[Math.min(xs.length-1,Math.max(0,Math.floor(p*(xs.length-1))))];
    const la=g.map(o=>o.lat).sort((x,y)=>x-y),ln=g.map(o=>o.lng).sort((x,y)=>x-y);
    map.fitBounds([[q(la,.08),q(ln,.08)],[q(la,.92),q(ln,.92)]],{padding:[12,12],maxZoom:15})}
  // ---- filters ----
  function match(o){const t=$('q').value.trim().toLowerCase(),b=$('beds').value,ba=$('baths').value,p=$('price').value,ty=$('type').value,sz=$('size').value,yb=$('built').value,nw=$('new').value;
    if(status==='saved'){if(!saved[o.uid])return false}else if(status&&o.st!==status)return false;
    if(sz&&!(o.sqft>=+sz))return false;if(nw&&!(o.dom!=null&&o.dom<=+nw))return false;
    if(yb){const[lo,hi]=yb.split('-');if(o.yr==null||(lo&&o.yr<+lo)||(hi&&o.yr>=+hi))return false}if(b&&!(o.bd>=+b))return false;if(ba&&!(o.ba>=+ba))return false;if(ty&&o.type!==ty)return false;
    if(p){const[lo,hi]=p.split('-'),pr=price(o);if(pr==null||pr<+lo||(hi&&pr>=+hi))return false}
    if(t&&!o._t.includes(t))return false;return true}
  function sorter(){const[k,dir='desc']=$('so').value.split('-'),s=dir==='asc'?1:-1;
    if(k==='date')return(a,b)=>((b.st==='S'?b.sd:b.upd)||'').localeCompare((a.st==='S'?a.sd:a.upd)||'');
    const v=o=>k==='price'?price(o):k==='ppsf'?ppsf(o):o.sqft;return(a,b)=>{const x=v(a),y=v(b);if(x==null)return 1;if(y==null)return -1;return s*(x-y)}}
  function rowHtml(o){const img=url(o.photo);
    return '<a class="row" data-uid="'+esc(o.uid)+'" href="'+esc(link(S,o))+'">'+(img?'<img src="'+esc(img)+'" alt="" loading="lazy">':'<span class="ph"></span>')
      +'<span class="a"><span class="addr">'+esc(o.addr||'Address withheld')+'</span><span class="city"><span class="status '+CLS[o.st]+'">'+LABEL[o.st]+'</span> · '+esc([o.city,o.zip].filter(Boolean).join(' '))+'</span></span>'
      +'<span class="p">'+money(price(o))+(hidden(o)?'<sup>†</sup>':'')+heart(o,saved[o.uid])+'</span><span class="m">'+[o.bd!=null&&num(o.bd)+' bd',o.ba!=null&&num(o.ba)+' ba',o.sqft&&num(o.sqft)+' sq ft',o.type&&esc(o.type)].filter(Boolean).join(' · ')+'</span></a>'}
  function renderList(keep){if(!keep)limit=PAGE;
    const b=map&&$('bound').checked?map.getBounds():null,vis=b?hits.filter(o=>geo(o)&&b.contains([o.lat,o.lng])):hits;
    $('g').innerHTML=vis.slice(0,limit).map(rowHtml).join('');$('none').style.display=vis.length?'none':'block';
    $('more').parentElement.style.display=vis.length>limit?'flex':'none';$('more').textContent='Show '+Math.min(PAGE,vis.length-limit)+' more of '+num(vis.length-limit);
    $('inview').textContent=b?num(vis.length)+' on the map':num(vis.length)+' listings'}
  function apply(fit){hits=all.filter(match).sort(sorter());drawMarkers();
    $('count').textContent=hits.length===all.length?num(all.length)+' properties':num(hits.length)+' of '+num(all.length)+' match';
    const ng=hits.filter(o=>!geo(o)).length;$('nogeo').textContent=ng?num(ng)+' without a map location (untick the box to list them)':'';
    $('reset').hidden=!(sel.some(e=>e.id!=='so'&&e.value)||status);
    if(fit&&hits.length)fitTo(hits);renderList();
    const q=new URLSearchParams();if(status)q.set('status',status);sel.forEach(e=>{if(e.value&&!(e.id==='so'&&e.value==='date'))q.set(e.id,e.value)});history.replaceState(null,'',q.toString()?'?'+q:location.pathname)}
  // ---- load ----
  try{const d=await loadState(S);all=d.rows.map(r=>{const o=obj(r);o._t=[o.addr,o.city,o.zip,o.mls,o.type].filter(Boolean).join(' ').toLowerCase();return o})}
  catch(e){$('count').textContent='Could not load listings ('+e.message+').';return}
  const counts=all.reduce((m,o)=>(m[o.st]=(m[o.st]||0)+1,m),{}),byId=new Map(all.map(o=>[o.uid,o]));
  const drawTabs=()=>{const ns=all.filter(o=>saved[o.uid]).length;
    $('tabs').innerHTML=[['','All',all.length],...['A','P','S','R'].filter(s=>counts[s]).map(s=>[s,LABEL[s],counts[s]]),...(ns||status==='saved'?[['saved','\u2665 Saved',ns]]:[])].map(([v,l,c])=>'<button type="button" data-st="'+v+'" aria-pressed="'+(v===status)+'">'+l+'<i>'+num(c)+'</i></button>').join('')};drawTabs();
  // hearts: save or unsave without opening the listing
  const onHeart=e=>{const hb=e.target.closest('.heart');if(!hb)return false;e.preventDefault();e.stopPropagation();const o=byId.get(hb.dataset.save);if(!o)return true;
    const on=toggleSave(S,o);saved=loadSaved();hb.outerHTML=heart(o,on);drawTabs();if(status==='saved')apply(false);return true};
  $('g').addEventListener('click',onHeart,true);$('g').addEventListener('keydown',e=>{if((e.key==='Enter'||e.key===' ')&&e.target.closest('.heart'))onHeart(e)},true);
  [...new Set(all.map(o=>o.type).filter(Boolean))].sort().forEach(t=>{const op=document.createElement('option');op.textContent=t;$('type').appendChild(op)});
  // Opens on live (for-sale) listings; ?status= (empty for all) overrides.
  const q=new URLSearchParams(location.search);sel.forEach(e=>{if(q.has(e.id))e.value=q.get(e.id)});status=q.has('status')?q.get('status'):'A';if(status&&status!=='saved'&&!counts[status])status='';
  const setTab=()=>drawTabs();setTab();
  $('tabs').addEventListener('click',e=>{const b=e.target.closest('[data-st]');if(!b)return;status=b.dataset.st;setTab();apply(false)});
  let tm;sel.forEach(e=>e.addEventListener('input',()=>{clearTimeout(tm);tm=setTimeout(()=>apply(e.id==='q'&&e.value.trim().length>1),e.id==='q'?300:0)}));
  $('more').addEventListener('click',()=>{limit+=PAGE;renderList(true)});
  $('bound').addEventListener('change',()=>renderList());
  $('reset').addEventListener('click',()=>{sel.forEach(e=>e.value=e.id==='so'?'date':'');status='';setTab();apply(true)});
  if(map){let mt;map.on('moveend',()=>{clearTimeout(mt);mt=setTimeout(()=>renderList(),120)})}
  // list and map stay linked: pointing at a row highlights its pin
  let hotClu=null;
  const cool=()=>{if(hot)hot.setStyle(PIN);hot=null;if(hotClu&&hotClu._icon)hotClu._icon.classList.remove('hot');hotClu=null};
  $('g').addEventListener('mouseover',e=>{const r=e.target.closest('.row');if(!r||!map)return;const m=byUid.get(r.dataset.uid);if(m===hot)return;cool();if(!m)return;
    const v=layer.getVisibleParent?layer.getVisibleParent(m):m;
    if(v&&v!==m){if(v._icon){v._icon.classList.add('hot');hotClu=v}hot=m;return}
    m.setStyle(HOT);m.bringToFront();hot=m});
  $('g').addEventListener('mouseleave',cool);
  document.querySelectorAll('[data-view]').forEach(b=>b.addEventListener('click',()=>{const list=b.dataset.view==='list';document.body.classList.toggle('listmode',list);
    document.querySelectorAll('[data-view]').forEach(x=>x.setAttribute('aria-pressed',x===b));if(!list&&map)setTimeout(()=>map.invalidateSize(),0);renderList()}));
  apply(false);fitTo(hits.length?hits:all);renderList()})();</script>`;
  return pageShell(`${group.name} listings`, body, `${group.listings.length} property listings in ${group.name}`, LEAFLET_CSS + LEAFLET_JS + CLUSTER_ASSETS);
}

const LISTING_CSS = `
.savebtn{margin-left:14px;font-size:13px;padding:4px 12px}.savebtn.on{color:var(--sold);border-color:var(--sold)}
.calc{display:flex;flex-wrap:wrap;gap:14px 22px;margin:4px 0 14px}.calc label{display:flex;flex-direction:column;gap:5px;font-size:12.5px;color:var(--muted)}
.calc span{display:flex;align-items:center;gap:6px;color:var(--ink)}.calc input,.calc select{font:inherit;font-size:14px;color:var(--ink);background:var(--field);border:1px solid var(--rule);border-radius:2px;padding:6px 8px;width:90px}.calc select{width:auto}
`;

function listingPage() {
  const body = `${masthead('<a class="noprint" id="back" href="index.html">← All states</a>')}
  <div id="root"><div class="intro"><div class="eyebrow">Listing</div><h1 id="h">Loading…</h1></div></div>
  <p class="fine">Information is believed reliable but not guaranteed and should be verified with the listing brokerage. MLS® and REALTOR® are trademarks of CREA and NAR.</p>
  <script>${MAP_JS}${CLIENT_LIB}
  (async()=>{const p=new URLSearchParams(location.search),S=p.get('s')||'',ID=p.get('id')||'',root=document.getElementById('root');
  const fail=m=>{root.innerHTML='<div class="intro"><div class="eyebrow">Listing</div><h1>Listing not found</h1><p>'+esc(m)+'</p><p><a href="index.html">Browse all states</a></p></div>'};
  if(!/^[a-z0-9-]+$/.test(S)||!ID)return fail('This link is incomplete.');
  document.getElementById('back').href='state-'+S+'.html';
  let d;try{d=await loadState(S)}catch(e){return fail('Could not load listings for this state ('+e.message+').')}
  document.getElementById('back').textContent='← '+d.name;
  const all=d.rows.map(obj),o=all.find(x=>x.uid===ID);if(!o)return fail('It may have been sold or removed since this page was built.');
  document.title=(o.addr||'Listing')+' — '+money(price(o));
  const rows=pairs=>{const it=pairs.filter(([,v])=>v!=null&&v!==''&&v!=='—'&&v!==false);return it.length?'<dl>'+it.map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(v)+'</dd>').join('')+'</dl>':''};
  const pp=ppsf(o);
  // Comparable sales from the same state file: sold within 12 months, 2 km, ±1 bed, ±25% sq ft.
  let comps=[],sum=null;if(o.lat!=null&&o.lng!=null){const cut=Date.now()-365*864e5;
    comps=all.filter(c=>c!==o&&c.st==='S'&&c.lat!=null&&c.lng!=null&&(!c.sd||Date.parse(c.sd)>=cut)&&(o.bd==null||c.bd==null||Math.abs(c.bd-o.bd)<=1)&&(!o.sqft||!c.sqft||Math.abs(c.sqft-o.sqft)/o.sqft<=.25))
      .map(c=>({...c,_d:km(o,c)})).filter(c=>c._d<=2).sort((a,b)=>a._d-b._d).slice(0,10);
    if(comps.length){const mp=median(comps.map(price)),mps=median(comps.map(ppsf));sum={n:comps.length,mp,mps,est:mps&&o.sqft?Math.round(mps*o.sqft/1000)*1000:null}}}
  const compsHtml=comps.length?'<section><h2>Comparable sales</h2><div class="figures"><div class="key"><span class="eyebrow">Indicated value</span><b>'+money(sum.est)+'</b></div><div><span class="eyebrow">Median sale</span><b>'+money(sum.mp)+'</b></div><div><span class="eyebrow">Median / sq ft</span><b>'+money(sum.mps)+'</b></div><div><span class="eyebrow">Sales</span><b>'+sum.n+'</b></div></div>'
    +'<div class="scroll"><table><thead><tr><th>Address</th><th class="r">Price</th><th>Sold</th><th class="r">Bd / Ba</th><th class="r">Sq ft</th><th class="r">Dist.</th></tr></thead><tbody>'
    +comps.map(c=>'<tr><td><a href="'+esc(link(S,c))+'">'+esc(c.addr||c.uid)+'</a></td><td class="r">'+money(price(c))+(hidden(c)?'<sup>†</sup>':'')+'</td><td>'+fdate(c.sd)+'</td><td class="r">'+num(c.bd)+' / '+num(c.ba)+'</td><td class="r">'+num(c.sqft)+'</td><td class="r">'+c._d.toFixed(1)+' km</td></tr>').join('')
    +'</tbody></table></div><p class="fine" style="margin-top:12px;padding:0;border:0">Indicated value is median $/sq ft × interior area and is not an appraisal.</p></section>':'';
  const img=url(o.photo),src=url(o.url);
  // Monthly cost estimate for homes for sale: an example rate the reader can change, not a quote.
  const buyable=(o.st==='A'||o.st==='P')&&o.lp>0;
  const costHtml=buyable?'<section class="noprint"><h2>Monthly cost estimate</h2><div class="calc"><label>Down payment<span><input id="dp" type="number" min="0" max="100" step="1" value="20"> %</span></label><label>Interest rate<span><input id="ir" type="number" min="0" max="25" step="0.05" value="'+(CUR==='CAD'?'4.75':'6.5')+'"> %</span></label><label>Term<span><select id="tm"><option value="30">30 years</option><option value="25"'+(CUR==='CAD'?' selected':'')+'>25 years</option><option value="20">20 years</option><option value="15">15 years</option></select></span></label></div><div class="figures" id="costs"></div><p class="fine" style="margin-top:10px;padding:0;border:0">Example rate; check current rates with a lender. Excludes insurance'+(o.tax?'':' and property tax (not listed)')+'.</p></section>':'';
  root.innerHTML='<div class="head"><div><div class="eyebrow"><span class="status '+CLS[o.st]+'">'+LABEL[o.st]+'</span>'+(o.st==='S'&&o.sd?' '+fdate(o.sd):'')+(o.mls?'<span class="dot">·</span>MLS® '+esc(o.mls):'')+'</div>'
    +'<h1>'+esc(o.addr||'Address withheld')+'</h1><div class="loc">'+esc([o.city,d.code,o.zip].filter(Boolean).join(', '))+'</div></div>'
    +'<div><div class="price">'+money(price(o))+(hidden(o)?'<sup>†</sup>':'')+'</div>'+(hidden(o)?'<span class="was">† Last list price · sale price not disclosed</span>':o.st==='S'&&o.sp&&o.lp&&o.lp!==o.sp?'<span class="was">Listed at '+money(o.lp)+'</span>':'')+'</div>'
    +'<div class="sum">'+[o.bd!=null&&num(o.bd)+' bd',o.ba!=null&&num(o.ba)+' ba',o.sqft&&num(o.sqft)+' sq ft',o.type&&esc(o.type)].filter(Boolean).join('<span class="dot">·</span>')+'<button type="button" class="btn savebtn noprint" id="save"></button></div></div>'
    +(img?'<div class="photos n1"><img src="'+esc(img)+'" alt="Photo of '+esc(o.addr||'the property')+'"></div>':'')
    +'<div class="cols"><div>'+(o.desc?'<section><h2>Remarks</h2><p class="remarks">'+esc(o.desc)+'</p></section>':'')+costHtml+compsHtml
    +(o.lat!=null?'<section class="noprint"><h2>Location</h2><div class="map" id="map" role="img" aria-label="Map"></div></section>':'')+'</div>'
    +'<div><section><h2>Property</h2>'+rows([['Property type',o.type],['Bedrooms',o.bd!=null&&num(o.bd)],['Bathrooms',o.ba!=null&&num(o.ba)],['Interior',o.sqft&&num(o.sqft)+' sq ft'],['Lot',o.lot&&num(o.lot)+' sq ft'],['Year built',o.yr]])+'</section>'
    +'<section><h2>Financial</h2>'+rows([['List price',o.lp&&money(o.lp)],['Sold price',o.sp?money(o.sp):hidden(o)&&'Not disclosed'],['Sold',o.sd&&fdate(o.sd)],['Price per sq ft',pp&&money(pp)],['HOA',o.hoa&&money(o.hoa)+' / mo'],['Property tax',o.tax&&money(o.tax)+' / yr'],['Days on market',o.dom!=null&&num(o.dom)]])+'</section>'
    +(o.agent||o.brok?'<section class="agent"><h2>Presented by</h2>'+(o.agent?'<p class="name">'+esc(o.agent)+'</p>':'')+(o.brok?'<p>'+esc(o.brok)+'</p>':'')+'</section>':'')
    +'<section><h2>Listing</h2>'+rows([['MLS® number',o.mls],['Last updated',o.upd&&fdate(o.upd)]])+(src?'<p class="src noprint"><a href="'+esc(src)+'" target="_blank" rel="noopener">All photos and details on '+(d.country==='CA'?'Realtor.ca':'Realtor.com')+' ↗</a></p>':'')+'</section></div></div>';
  // Save button
  const sb=document.getElementById('save'),paint=()=>{const on=!!loadSaved()[o.uid];sb.textContent=on?'\u2665 Saved':'\u2661 Save';sb.setAttribute('aria-pressed',on);sb.classList.toggle('on',on)};paint();
  sb.addEventListener('click',()=>{toggleSave(S,o);paint()});
  // Monthly cost: principal and interest on the loan, plus tax and HOA when the listing gives them
  if(buyable){const $c=id=>document.getElementById(id);const calc=()=>{const dp=Math.min(100,Math.max(0,+$c('dp').value||0)),r=Math.max(0,+$c('ir').value||0)/1200,n=(+$c('tm').value)*12,L=o.lp*(1-dp/100);
    const pi=r?L*r/(1-Math.pow(1+r,-n)):L/n,tx=o.tax?o.tax/12:0,ho=o.hoa||0;
    $c('costs').innerHTML='<div class="key"><span class="eyebrow">Per month</span><b>'+money(pi+tx+ho)+'</b></div><div><span class="eyebrow">Loan payment</span><b>'+money(pi)+'</b></div>'+(tx?'<div><span class="eyebrow">Property tax</span><b>'+money(tx)+'</b></div>':'')+(ho?'<div><span class="eyebrow">HOA</span><b>'+money(ho)+'</b></div>':'')+'<div><span class="eyebrow">Down payment</span><b>'+money(o.lp-L)+'</b></div>'};
    ['dp','ir','tm'].forEach(id=>$c(id).addEventListener('input',calc));calc()}
  if(o.lat!=null){const pts=[{lat:o.lat,lng:o.lng,status:CLS[o.st],subject:true},...comps.map(c=>({lat:c.lat,lng:c.lng,status:'Sold',html:'<a class="pop" href="'+esc(link(S,c))+'"><b>'+esc(c.addr||'')+'</b><span>Sold · '+money(price(c))+'</span></a>'}))];
    const go=()=>mlsMap(document.getElementById('map'),pts);document.readyState==='complete'?go():addEventListener('load',go)}
  })();</script>`;
  return pageShell('Listing', `<style>${LISTING_CSS}</style>` + body, 'Property listing', LEAFLET_CSS + LEAFLET_JS);
}

/**
 * Writes the site into `out`. Returns { files, bytes, states, listings, descriptions }.
 * @param {object[]} listings  hydrated rows from db.query
 * @param {{ descCap?: number }} opts  characters of description to keep per listing (0 = none)
 */
/** Search index for the front page: every city and ZIP / postal-code area, with its state page. */
export function placesIndex(groups) {
  const out = [];
  for (const g of groups) {
    const slug = stateSlug(g.code, g.country); const cities = new Map(); const zips = new Map();
    for (const l of g.listings) {
      if (l.city) cities.set(l.city, (cities.get(l.city) ?? 0) + 1);
      const z = l.postalCode ? (g.country === 'CA' ? String(l.postalCode).replace(/\s+/g, '').slice(0, 3).toUpperCase() : String(l.postalCode).slice(0, 5)) : null;
      if (z) zips.set(z, (zips.get(z) ?? 0) + 1);
    }
    for (const [n, c] of cities) out.push([n, slug, g.code, c, 'c']);
    for (const [n, c] of zips) out.push([n, slug, g.code, c, 'z']);
  }
  return out;
}

const HOME_CSS = `
.gsearch{position:relative;margin:26px 0 6px;max-width:640px}
.gsearch input{width:100%;font:inherit;font-size:17px;color:var(--ink);background:var(--field);border:1px solid var(--rule-strong);border-radius:2px;padding:12px 14px;height:50px}
.gsearch input:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:transparent}
.sugg{position:absolute;left:0;right:0;top:100%;z-index:10;background:var(--paper);border:1px solid var(--rule-strong);border-top:0;box-shadow:0 8px 24px rgba(0,0,0,.18)}
.sugg a{display:flex;justify-content:space-between;gap:12px;padding:10px 14px;color:inherit;text-decoration:none;border-top:1px solid var(--rule)}
.sugg a:hover,.sugg a.cur{background:color-mix(in srgb,var(--accent) 10%,transparent)}.sugg small{color:var(--muted)}
.savedlist{margin:22px 0 4px}.savedlist h2{margin-bottom:8px}.savedgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}
.savedgrid a{display:block;color:inherit;text-decoration:none;border:1px solid var(--rule);position:relative}.savedgrid img,.savedgrid .ph{display:block;width:100%;height:130px;object-fit:cover;background:var(--rule)}
.savedgrid .t{padding:8px 10px}.savedgrid b{display:block}.savedgrid small{color:var(--muted);font-size:12.5px}
.savedgrid .x{position:absolute;top:6px;right:6px;background:var(--paper);border:1px solid var(--rule);border-radius:50%;width:28px;height:28px;cursor:pointer;color:var(--ink)}
`;

const HOME_TOP = `<style>${HOME_CSS}</style>
  <div class="gsearch noprint"><input id="gq" type="search" autocomplete="off" placeholder="Search a city, ZIP or postal code" aria-label="Search a city, ZIP or postal code" aria-controls="gs" aria-autocomplete="list"><div class="sugg" id="gs" role="listbox" hidden></div></div>
  <div class="savedlist noprint" id="savedbox" hidden><h2>Saved homes</h2><div class="savedgrid" id="saved"></div></div>
  <script>(()=>{const $=id=>document.getElementById(id),q=$('gq'),box=$('gs');let P=null,cur=-1,items=[];
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const load=()=>P||(P=fetch('data/places.json').then(r=>r.json()).catch(()=>[]));
  async function suggest(){const t=q.value.trim().toLowerCase();if(t.length<2){box.hidden=true;return}const all=await load();
    const hit=all.filter(p=>p[0].toLowerCase().includes(t)).sort((a,b)=>(b[0].toLowerCase().startsWith(t)-a[0].toLowerCase().startsWith(t))||b[3]-a[3]).slice(0,8);
    items=hit.map(p=>({href:'state-'+p[1]+'.html?status=A&q='+encodeURIComponent(p[0]),html:'<span>'+esc(p[0])+', '+esc(p[2])+(p[4]==='z'?' <small>'+(/^[a-z]/i.test(p[0])?'postal area':'ZIP')+'</small>':'')+'</span><small>'+p[3].toLocaleString('en-US')+(p[3]===1?' listing':' listings')+'</small>'}));
    cur=items.length?0:-1;box.innerHTML=items.length?items.map((x,i)=>'<a role="option" href="'+esc(x.href)+'" class="'+(i===0?'cur':'')+'">'+x.html+'</a>').join(''):'<a aria-disabled="true"><span>No city or ZIP matches</span></a>';box.hidden=false}
  let tm;q.addEventListener('input',()=>{clearTimeout(tm);tm=setTimeout(suggest,120)});q.addEventListener('focus',load,{once:true});
  q.addEventListener('keydown',e=>{const as=[...box.querySelectorAll('a[href]')];if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();if(!as.length)return;cur=(cur+(e.key==='ArrowDown'?1:-1)+as.length)%as.length;as.forEach((a,i)=>a.classList.toggle('cur',i===cur))}
    else if(e.key==='Enter'&&as[cur]){e.preventDefault();location.href=as[cur].getAttribute('href')}else if(e.key==='Escape')box.hidden=true});
  document.addEventListener('click',e=>{if(!e.target.closest('.gsearch'))box.hidden=true});
  // saved homes, from this browser
  const KEY='mls-saved-v1',get=()=>{try{return JSON.parse(localStorage.getItem(KEY)||'{}')||{}}catch(e){return {}}};
  const fmt=(v,c)=>v==null?'—':new Intl.NumberFormat(c==='CAD'?'en-CA':'en-US',{style:'currency',currency:c||'USD',maximumFractionDigits:0}).format(v);
  function draw(){const m=get(),xs=Object.values(m).sort((a,b)=>(b.at||0)-(a.at||0));$('savedbox').hidden=!xs.length;
    $('saved').innerHTML=xs.map(x=>{const img=typeof x.photo==='string'&&/^https?:\\/\\//i.test(x.photo)?x.photo:null;return '<a href="listing.html?s='+encodeURIComponent(x.s)+'&id='+encodeURIComponent(x.uid)+'">'+(img?'<img src="'+esc(img)+'" alt="" loading="lazy">':'<span class="ph"></span>')
      +'<span class="t"><b>'+fmt(x.price,x.cur)+'</b><small>'+esc(x.addr||'Address withheld')+' · '+esc(x.city||'')+'</small></span><button type="button" class="x" data-uid="'+esc(x.uid)+'" aria-label="Remove from saved">\u2715</button></a>'}).join('')}
  $('saved').addEventListener('click',e=>{const b=e.target.closest('.x');if(!b)return;e.preventDefault();const m=get();delete m[b.dataset.uid];try{localStorage.setItem(KEY,JSON.stringify(m))}catch(err){}draw()});
  draw()})();</script>`;

export function buildSite(listings, out, { descCap = 280 } = {}) {
  mkdirSync(join(out, 'data'), { recursive: true });
  const byState = new Map();
  for (const l of listings) {
    const country = l.country === 'CA' ? 'CA' : 'US';
    const k = `${country}|${l.stateOrProvince || 'Other'}`;
    if (!byState.has(k)) byState.set(k, []);
    byState.get(k).push(l);
  }
  const groups = [...byState.entries()].map(([k, ls]) => {
    const [country, code] = k.split('|');
    return { country, code, name: STATE_NAMES[code] ?? code, href: `state-${stateSlug(code, country)}.html`, listings: ls };
  })
    .sort((a, b) => a.name.localeCompare(b.name));
  let bytes = 0; let files = 0;
  const write = (path, text) => { writeFileSync(join(out, path), text); bytes += Buffer.byteLength(text); files++; };
  for (const g of groups) {
    write(join('data', `${stateSlug(g.code, g.country)}.json`), JSON.stringify({ code: g.code, country: g.country, name: g.name, built: new Date().toISOString(), fields: FIELDS, urlBook: URL_BOOK, ...encodeRows(g.listings.map((l) => row(l, descCap))) }));
    write(g.href, statePage(g, marketStats(g.listings)));
  }
  write('listing.html', listingPage());
  write(join('data', 'places.json'), JSON.stringify(placesIndex(groups)));
  write('index.html', directoryPage(groups, { top: HOME_TOP }));
  // No cleanUrls: links carry query strings (listing.html?s=..&id=..), and a redirect per click is waste.
  write('vercel.json', JSON.stringify({ headers: [{ source: '/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] }] }, null, 2));
  return { files, bytes, states: groups.length, listings: listings.length, descriptions: descCap > 0 };
}
