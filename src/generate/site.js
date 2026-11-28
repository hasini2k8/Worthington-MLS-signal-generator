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
  const sel=['q','beds','baths','price','type','so'].map($);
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
  function match(o){const t=$('q').value.trim().toLowerCase(),b=$('beds').value,ba=$('baths').value,p=$('price').value,ty=$('type').value;
    if(status&&o.st!==status)return false;if(b&&!(o.bd>=+b))return false;if(ba&&!(o.ba>=+ba))return false;if(ty&&o.type!==ty)return false;
    if(p){const[lo,hi]=p.split('-'),pr=price(o);if(pr==null||pr<+lo||(hi&&pr>=+hi))return false}
    if(t&&!o._t.includes(t))return false;return true}
  function sorter(){const[k,dir='desc']=$('so').value.split('-'),s=dir==='asc'?1:-1;
    if(k==='date')return(a,b)=>((b.st==='S'?b.sd:b.upd)||'').localeCompare((a.st==='S'?a.sd:a.upd)||'');
    const v=o=>k==='price'?price(o):k==='ppsf'?ppsf(o):o.sqft;return(a,b)=>{const x=v(a),y=v(b);if(x==null)return 1;if(y==null)return -1;return s*(x-y)}}
  function rowHtml(o){const img=url(o.photo);
    return '<a class="row" data-uid="'+esc(o.uid)+'" href="'+esc(link(S,o))+'">'+(img?'<img src="'+esc(img)+'" alt="" loading="lazy">':'<span class="ph"></span>')
      +'<span class="a"><span class="addr">'+esc(o.addr||'Address withheld')+'</span><span class="city"><span class="status '+CLS[o.st]+'">'+LABEL[o.st]+'</span> · '+esc([o.city,o.zip].filter(Boolean).join(' '))+'</span></span>'
      +'<span class="p">'+money(price(o))+(hidden(o)?'<sup>†</sup>':'')+'</span><span class="m">'+[o.bd!=null&&num(o.bd)+' bd',o.ba!=null&&num(o.ba)+' ba',o.sqft&&num(o.sqft)+' sq ft',o.type&&esc(o.type)].filter(Boolean).join(' · ')+'</span></a>'}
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
  const counts=all.reduce((m,o)=>(m[o.st]=(m[o.st]||0)+1,m),{});
  $('tabs').innerHTML=[['','All',all.length],...['A','P','S','R'].filter(s=>counts[s]).map(s=>[s,LABEL[s],counts[s]])].map(([v,l,c])=>'<button type="button" data-st="'+v+'" aria-pressed="false">'+l+'<i>'+num(c)+'</i></button>').join('');
  [...new Set(all.map(o=>o.type).filter(Boolean))].sort().forEach(t=>{const op=document.createElement('option');op.textContent=t;$('type').appendChild(op)});
  // Opens on live (for-sale) listings; ?status= (empty for all) overrides.
  const q=new URLSearchParams(location.search);sel.forEach(e=>{if(q.has(e.id))e.value=q.get(e.id)});status=q.has('status')?q.get('status'):'A';if(status&&!counts[status])status='';
  const setTab=()=>document.querySelectorAll('[data-st]').forEach(x=>x.setAttribute('aria-pressed',x.dataset.st===status));setTab();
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
  root.innerHTML='<div class="head"><div><div class="eyebrow"><span class="status '+CLS[o.st]+'">'+LABEL[o.st]+'</span>'+(o.st==='S'&&o.sd?' '+fdate(o.sd):'')+(o.mls?'<span class="dot">·</span>MLS® '+esc(o.mls):'')+'</div>'
    +'<h1>'+esc(o.addr||'Address withheld')+'</h1><div class="loc">'+esc([o.city,d.code,o.zip].filter(Boolean).join(', '))+'</div></div>'
    +'<div><div class="price">'+money(price(o))+(hidden(o)?'<sup>†</sup>':'')+'</div>'+(hidden(o)?'<span class="was">† Last list price · sale price not disclosed</span>':o.st==='S'&&o.sp&&o.lp&&o.lp!==o.sp?'<span class="was">Listed at '+money(o.lp)+'</span>':'')+'</div>'
    +'<div class="sum">'+[o.bd!=null&&num(o.bd)+' bd',o.ba!=null&&num(o.ba)+' ba',o.sqft&&num(o.sqft)+' sq ft',o.type&&esc(o.type)].filter(Boolean).join('<span class="dot">·</span>')+'</div></div>'
    +(img?'<div class="photos n1"><img src="'+esc(img)+'" alt="Photo of '+esc(o.addr||'the property')+'"></div>':'')
    +'<div class="cols"><div>'+(o.desc?'<section><h2>Remarks</h2><p class="remarks">'+esc(o.desc)+'</p></section>':'')+compsHtml
    +(o.lat!=null?'<section class="noprint"><h2>Location</h2><div class="map" id="map" role="img" aria-label="Map"></div></section>':'')+'</div>'
    +'<div><section><h2>Property</h2>'+rows([['Property type',o.type],['Bedrooms',o.bd!=null&&num(o.bd)],['Bathrooms',o.ba!=null&&num(o.ba)],['Interior',o.sqft&&num(o.sqft)+' sq ft'],['Lot',o.lot&&num(o.lot)+' sq ft'],['Year built',o.yr]])+'</section>'
    +'<section><h2>Financial</h2>'+rows([['List price',o.lp&&money(o.lp)],['Sold price',o.sp?money(o.sp):hidden(o)&&'Not disclosed'],['Sold',o.sd&&fdate(o.sd)],['Price per sq ft',pp&&money(pp)],['HOA',o.hoa&&money(o.hoa)+' / mo'],['Property tax',o.tax&&money(o.tax)+' / yr'],['Days on market',o.dom!=null&&num(o.dom)]])+'</section>'
    +(o.agent||o.brok?'<section class="agent"><h2>Presented by</h2>'+(o.agent?'<p class="name">'+esc(o.agent)+'</p>':'')+(o.brok?'<p>'+esc(o.brok)+'</p>':'')+'</section>':'')
    +'<section><h2>Listing</h2>'+rows([['MLS® number',o.mls],['Last updated',o.upd&&fdate(o.upd)]])+(src?'<p class="src noprint"><a href="'+esc(src)+'" target="_blank" rel="noopener">All photos and details on '+(d.country==='CA'?'Realtor.ca':'Realtor.com')+' ↗</a></p>':'')+'</section></div></div>';
  if(o.lat!=null){const pts=[{lat:o.lat,lng:o.lng,status:CLS[o.st],subject:true},...comps.map(c=>({lat:c.lat,lng:c.lng,status:'Sold',html:'<a class="pop" href="'+esc(link(S,c))+'"><b>'+esc(c.addr||'')+'</b><span>Sold · '+money(price(c))+'</span></a>'}))];
    const go=()=>mlsMap(document.getElementById('map'),pts);document.readyState==='complete'?go():addEventListener('load',go)}
  })();</script>`;
  return pageShell('Listing', body, 'Property listing', LEAFLET_CSS + LEAFLET_JS);
}

/**
 * Writes the site into `out`. Returns { files, bytes, states, listings, descriptions }.
 * @param {object[]} listings  hydrated rows from db.query
 * @param {{ descCap?: number }} opts  characters of description to keep per listing (0 = none)
 */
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
  write('index.html', directoryPage(groups));
  // No cleanUrls: links carry query strings (listing.html?s=..&id=..), and a redirect per click is waste.
  write('vercel.json', JSON.stringify({ headers: [{ source: '/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] }] }, null, 2));
  return { files, bytes, states: groups.length, listings: listings.length, descriptions: descCap > 0 };
}
