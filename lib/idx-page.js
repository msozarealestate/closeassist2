// HTML for the public listing search at /homes/<agent-slug>[/<MLS #>].
// Served by api/idx.js (so it 404s with the rest of the feature while
// IDX_PUBLIC_ENABLED is off). One request: the first page of results (or the
// listing) is embedded as JSON; filters and "show more" call /api/idx.
// Original design and wording; plain CSS/JS, no external fonts or scripts —
// except MapLibre GL + OpenStreetMap tiles, loaded only when the map view
// is enabled (IDX_MAP_ENABLED).

// MLS GRID-approved IDX icon (IDX Rule 23). We don't have the approved file
// yet; until it's added to public/img/ and this is set, a text badge holds the slot.
export const MLSGRID_LOGO_URL = "";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// JSON inside <script>: neutralise "</script>", "<!--" and U+2028/9.
export const safeJson = (v) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

export function notFoundHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Not found</title></head><body style="font-family:system-ui,sans-serif;padding:60px 20px;text-align:center;color:#444"><h1 style="font-size:22px">Page not found</h1></body></html>`;
}

export function renderPage(boot) {
  const a = boot.agent;
  const title = boot.detail
    ? `${boot.detail.addressHidden ? boot.detail.city : [boot.detail.street, boot.detail.city].filter(Boolean).join(", ")} — ${a.brokerage}`
    : `Homes for sale — ${a.name}, ${a.brokerage}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(`Browse homes for sale with ${a.name} of ${a.brokerage}.`)}" />
<style>
:root{--ink:#1d2b2a;--ink2:#3b4a48;--accent:#c8553d;--paper:#f7f5f0;--card:#fff;--line:#e4dfd5;--soft:#eef3f1;--good:#2f6f5e}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--ink)}
button,input,select,textarea{font:inherit;color:inherit}
.top{background:var(--ink);color:#fff;padding:16px 18px 14px}
.top .in{max-width:1180px;margin:0 auto;display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.brk{font-size:22px;font-weight:800;letter-spacing:.01em;line-height:1.15}
.who{font-size:14px;opacity:.9;margin-top:2px}
.contact{display:flex;gap:8px;flex-wrap:wrap}
.contact a{background:#fff;color:var(--ink);text-decoration:none;font-weight:700;font-size:14px;border-radius:999px;padding:8px 14px}
.wrap{max-width:1180px;margin:0 auto;padding:14px 16px 40px}
.search{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:12px;display:grid;gap:10px;grid-template-columns:1fr auto;margin-top:-6px;position:relative;box-shadow:0 6px 20px rgba(29,43,42,.06)}
.search .where{grid-column:1/2}
.search input,.search select{width:100%;border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:#fff;min-height:44px}
.btn{border:0;border-radius:10px;background:var(--accent);color:#fff;font-weight:700;padding:10px 16px;min-height:44px;cursor:pointer}
.btn.ghost{background:var(--soft);color:var(--ink)}
.filters{grid-column:1/-1;display:none;gap:8px;grid-template-columns:repeat(2,1fr)}
.filters.open{display:grid}
.filters label{font-size:12px;font-weight:700;color:var(--ink2);display:grid;gap:4px}
@media(min-width:860px){.search{grid-template-columns:2fr repeat(7,1fr)}.search .where{grid-column:auto}.filters{display:contents}.ftoggle{display:none}.filters label span{display:none}}
.bar{display:flex;justify-content:space-between;align-items:center;margin:14px 2px 10px;gap:10px;flex-wrap:wrap}
.count{font-weight:700}
.grid{display:grid;gap:14px;grid-template-columns:1fr}
@media(min-width:620px){.grid{grid-template-columns:repeat(2,1fr)}}
@media(min-width:980px){.grid{grid-template-columns:repeat(3,1fr)}}
.c{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;text-decoration:none;color:var(--ink);display:flex;flex-direction:column}
.c:focus-visible{outline:3px solid var(--accent)}
.ph{aspect-ratio:3/2;background:linear-gradient(135deg,#dfe7e4,#efe9df);position:relative;display:flex;align-items:center;justify-content:center;color:var(--ink2);font-size:13px}
.ph img{width:100%;height:100%;object-fit:cover;display:block}
.chip{position:absolute;left:10px;top:10px;background:#fff;color:var(--ink);font-weight:800;font-size:12px;border-radius:999px;padding:4px 10px;letter-spacing:.02em}
.chip.cs{background:var(--accent);color:#fff}
.chip.static{position:static;display:inline-block;border:1px solid var(--line)}
.cb{padding:10px 12px 12px;display:grid;gap:2px}
.pr{font-size:21px;font-weight:800}
.ad{font-weight:600}
.ft{color:var(--ink2)}
.lo{color:var(--ink);font-size:13.5px;border-top:1px solid var(--line);margin-top:6px;padding-top:6px}
.more{display:flex;justify-content:center;margin:18px 0}
.empty{background:var(--card);border:1px dashed var(--line);border-radius:14px;padding:28px;text-align:center}
.notice{background:#fff7e6;border:1px solid #f0d9a8;border-radius:12px;padding:10px 12px;margin:12px 0;font-weight:600}
/* detail */
.back{display:inline-block;margin:6px 0 10px;font-weight:700;text-decoration:none}
.gal{display:grid;grid-auto-flow:column;grid-auto-columns:92%;gap:8px;overflow-x:auto;scroll-snap-type:x mandatory;border-radius:14px}
.gal img,.gal .ph{scroll-snap-align:start;width:100%;aspect-ratio:3/2;object-fit:cover;border-radius:12px;display:block}
@media(min-width:860px){.gal{grid-auto-columns:60%}}
.dh{display:grid;gap:4px;margin:14px 0 6px}
.dh .pr{font-size:28px}
.facts{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 12px}
.facts div{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 12px}
.facts b{display:block;font-size:17px}
.facts span{font-size:12px;color:var(--ink2);font-weight:700}
.cols{display:grid;gap:14px}
@media(min-width:900px){.cols{grid-template-columns:1.6fr 1fr;align-items:start}}
.box{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px}
.box h2{font-size:17px;margin:0 0 8px}
.credit{display:grid;gap:4px;font-size:15px}
.credit b{font-weight:700}
.remarks{white-space:pre-wrap}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0}
dt{color:var(--ink2);font-weight:700}
dd{margin:0}
.tabs{display:flex;gap:6px;margin-bottom:10px}
.tabs button{flex:1;border:1px solid var(--line);background:var(--soft);border-radius:10px;padding:9px;font-weight:700;cursor:pointer;min-height:44px}
.tabs button[aria-selected=true]{background:var(--ink);color:#fff;border-color:var(--ink)}
form{display:grid;gap:8px}
form label{font-size:13px;font-weight:700;display:grid;gap:4px}
form input,form textarea,form select{border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:#fff;min-height:44px;width:100%}
form .row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.consent{display:flex;gap:8px;align-items:flex-start;font-weight:400;font-size:12.5px;line-height:1.45}
.consent input{min-height:auto;width:auto;margin-top:3px}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.ok{background:#e8f4ef;border:1px solid #b9dccd;border-radius:10px;padding:10px 12px;font-weight:700;color:var(--good)}
.err{color:#a33;font-weight:700;font-size:14px}
/* required notices */
.legal{margin-top:26px;border-top:2px solid var(--line);padding-top:16px;display:grid;gap:10px;font-size:13.5px;color:var(--ink)}
.legal p{margin:0}
.kw-broker{display:grid;gap:6px;justify-items:start;margin-top:6px}.kw-broker img{width:200px;max-width:100%;height:auto;display:block}
.src{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-weight:700}
.logo{display:inline-flex;align-items:center;justify-content:center;border:2px solid var(--ink);border-radius:6px;padding:3px 8px;font-weight:900;font-size:12px;letter-spacing:.06em;min-height:30px}
.logo img{height:30px;display:block}
.by{color:var(--ink2);font-size:12.5px}
/* saved search signup */
.alertbox{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin:0 0 14px;max-width:620px}
.savebar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0 10px}
.savebar .btn.on{background:var(--good)}
.alertbox h2{font-size:17px;margin:0 0 4px}
.alertbox .sum{color:var(--ink2);font-size:14px;margin:0 0 10px}
/* share + map view (IDX_MAP_ENABLED) */
.cwrap{position:relative}
.sharebtn{position:absolute;right:10px;top:10px;z-index:2;background:#fff;border:1px solid var(--line);color:var(--ink);font-weight:700;font-size:12.5px;border-radius:999px;padding:6px 12px;min-height:32px;cursor:pointer;box-shadow:0 2px 8px rgba(29,43,42,.14)}
.barbtns{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.vtoggle{display:inline-flex;border:1px solid var(--line);border-radius:10px;overflow:hidden}
.vtoggle button{border:0;background:#fff;padding:9px 16px;font-weight:700;cursor:pointer;min-height:44px;color:var(--ink)}
.vtoggle button[aria-pressed=true]{background:var(--ink);color:#fff}
#mapwrap{margin:2px 0 8px}
#map{height:540px;max-height:70vh;border-radius:14px;border:1px solid var(--line);overflow:hidden;background:var(--soft)}
.pin{background:var(--ink);color:#fff;font-weight:800;font-size:12.5px;border-radius:999px;padding:5px 9px;border:2px solid #fff;box-shadow:0 2px 8px rgba(29,43,42,.35);cursor:pointer;white-space:nowrap}
.pin.cs{background:var(--accent)}
.map-pop{font:14px/1.45 system-ui,sans-serif;color:var(--ink);min-width:180px}
.map-pop .pp{font-size:17px;font-weight:800}
.map-pop a{font-weight:700}
.mapnote{font-size:12.5px;color:var(--ink2);margin-top:6px}
.toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:var(--ink);color:#fff;font-weight:700;font-size:14px;border-radius:999px;padding:10px 18px;z-index:60;box-shadow:0 8px 24px rgba(29,43,42,.3)}
.dshare{margin:2px 0 10px}
</style>
${boot.mapEnabled ? '<link href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" rel="stylesheet" />\n<script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>' : ""}
</head>
<body>
<header class="top"><div class="in">
  <div><div class="brk">${esc(a.brokerage)}</div><div class="who">${esc(a.name)} · Homes for sale</div></div>
  <div class="contact">${boot.portal ? `<a href="/homes/${encodeURIComponent(a.slug)}/account">My homes</a>` : ""}${a.phone ? `<a href="tel:${esc(a.phone.replace(/[^\d+]/g, ""))}">Call ${esc(a.phone)}</a>` : ""}${a.email ? `<a href="mailto:${esc(a.email)}">Email ${esc(a.name.split(" ")[0])}</a>` : ""}</div>
</div></header>
<main class="wrap" id="app"></main>
<script id="boot" type="application/json">${safeJson(boot)}</script>
<script>
(function(){
"use strict";
var B=JSON.parse(document.getElementById("boot").textContent);
var A=B.agent, N=B.notices, BASE="/homes/"+encodeURIComponent(A.slug), app=document.getElementById("app");
var LOGO=${safeJson(MLSGRID_LOGO_URL)};
var state={q:Object.assign({},B.query||{}),results:(B.search&&B.search.results)||[],total:(B.search&&B.search.total)||0,page:(B.search&&B.search.page)||1,view:"list"};
// ── site-activity tracking (lib/idx-tracking.js) ──
// Anonymous visitorId in localStorage (never a cookie: withsoza.com proxies
// /homes and strips cookie headers, so cookies would not survive the proxy).
var VID=null,LT="",SRC={utmSource:"",referrerHost:""};
try{
  VID=localStorage.getItem("ca-idx-visitor");
  if(!VID||!/^[A-Za-z0-9_-]{16,80}$/.test(VID)){VID=(window.crypto&&crypto.randomUUID)?crypto.randomUUID():"v"+Date.now().toString(36)+Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2);localStorage.setItem("ca-idx-visitor",VID)}
  var usp=new URLSearchParams(location.search),utm=usp.get("utm_source")||"",ref="";
  try{if(document.referrer){var rh=new URL(document.referrer).hostname;if(rh&&rh!==location.hostname)ref=rh}}catch(_){}
  var savedSrc=JSON.parse(localStorage.getItem("ca-idx-src")||"null");
  if(utm||ref||!savedSrc){SRC={utmSource:utm.slice(0,60),referrerHost:ref.slice(0,100)};localStorage.setItem("ca-idx-src",JSON.stringify(SRC))}
  else SRC=savedSrc;
  // Linking-only token (portal sign-in / alert-email links carry it in the
  // fragment): persist per agent, strip from the URL, send in payloads so
  // activity attaches to the contact through the withsoza proxy too.
  var ltm=/(?:^|[#&])ca-lt=([A-Za-z0-9_.-]{10,160})/.exec(location.hash||"");
  if(ltm){LT=ltm[1];localStorage.setItem("ca-idx-link-"+A.slug,LT);try{history.replaceState(null,"",location.pathname+location.search)}catch(_){}}
  else LT=localStorage.getItem("ca-idx-link-"+A.slug)||"";
}catch(_){}
function saveLT(j){try{if(j&&j.linkToken){LT=j.linkToken;localStorage.setItem("ca-idx-link-"+A.slug,LT)}}catch(_){}}
function track(event,data){
  if(!VID)return;
  try{
    var payload=Object.assign({action:"track",agent:A.slug,visitorId:VID,linkToken:LT||undefined,event:event,utmSource:SRC.utmSource||"",referrerHost:SRC.referrerHost||""},data||{});
    fetch("/api/idx",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),keepalive:true}).catch(function(){});
  }catch(_){}
}
var lastSearchSig="",searchTmr=null;
function trackSearch(q,total){
  var sig=JSON.stringify([q.where||"",q.min||"",q.max||"",q.beds||"",q.baths||"",q.type||"",q.status||""]);
  if(sig===lastSearchSig)return;
  clearTimeout(searchTmr);
  searchTmr=setTimeout(function(){lastSearchSig=sig;track("search",{where:q.where||"",minPrice:q.min||null,maxPrice:q.max||null,beds:q.beds||null,baths:q.baths||null,homeType:q.type||"",resultCount:total})},800);
}
var lastViewId="";
function trackView(c){
  if(!c||lastViewId===c.id)return;
  lastViewId=c.id;
  track("listing_view",{listingId:c.id});
}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function money(n){return n==null?"Price not listed":"$"+Number(n).toLocaleString("en-US")}
function fmtNum(n){return n==null?"":Number(n).toLocaleString("en-US")}
function bathTxt(b){return b==null?"":(Math.round(b*2)/2)+""}
function addr(c){return c.addressHidden?"Address not shown at the seller's request":esc(c.street)}
function place(c){return esc([c.city,(c.state||"")+(c.zip?" "+c.zip:"")].filter(Boolean).join(", "))}
function statusChip(c){return '<span class="chip'+(c.status==="coming_soon"?" cs":"")+'">'+(c.status==="coming_soon"?"Coming Soon":"Active")+'</span>'}
function photo(c,eager){return c.photo?'<img src="'+esc(c.photo)+'" alt="'+esc((c.addressHidden?c.city:c.street)+" exterior")+'" '+(eager?'fetchpriority="high"':'loading="lazy"')+' decoding="async">':'<span>Photo coming soon</span>'}
function card(c,i){
  var f=[c.beds!=null?c.beds+" bd":"",c.baths!=null?bathTxt(c.baths)+" ba":"",c.sqft?fmtNum(c.sqft)+" sq ft":""].filter(Boolean).join(" · ");
  return '<div class="cwrap"><a class="c" href="'+BASE+"/"+encodeURIComponent(c.id)+'" data-id="'+esc(c.id)+'"><div class="ph">'+photo(c,i<3)+statusChip(c)+'</div><div class="cb"><div class="pr">'+money(c.price)+'</div><div class="ad">'+addr(c)+'</div><div class="ft">'+place(c)+'</div><div class="ft">'+esc(f)+'</div><div class="lo">MLS #'+esc(c.id)+' · Listed by '+esc(c.office)+'</div></div></a>'+(B.mapEnabled?'<button type="button" class="sharebtn" data-share="'+esc(c.id)+'" aria-label="Share this home">Share</button>':"")+'</div>';
}
function toast(msg){var t=document.createElement("div");t.className="toast";t.textContent=msg;document.body.appendChild(t);setTimeout(function(){t.remove()},2200)}
function shareLink(title,url){
  if(navigator.share){navigator.share({title:title,url:url}).catch(function(){})}
  else if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(url).then(function(){toast("Link copied")},function(){window.prompt("Copy this link:",url)})}
  else window.prompt("Copy this link:",url);
}
app.addEventListener("click",function(e){
  var b=e.target&&e.target.closest?e.target.closest("[data-share]"):null;
  if(!b)return;
  e.preventDefault();
  shareLink(document.title,location.origin+BASE+"/"+encodeURIComponent(b.getAttribute("data-share")));
});
function opts(list,cur,first){return '<option value="">'+first+'</option>'+list.map(function(v){var val=typeof v==="object"?v[0]:v,lab=typeof v==="object"?v[1]:v;return '<option value="'+esc(val)+'"'+(String(cur||"")===String(val)?" selected":"")+'>'+esc(lab)+'</option>'}).join("")}
var PRICES=[100000,150000,200000,250000,300000,350000,400000,450000,500000,600000,700000,800000,1000000,1500000].map(function(p){return [p,"$"+(p>=1e6?(p/1e6)+"M":(p/1000)+"k")]});
function searchForm(){
  var q=state.q,F=B.facets||{types:[],cities:[]};
  return '<form class="search" id="sf" role="search" novalidate>'+
  '<input class="where" name="where" list="cities" placeholder="City or ZIP" aria-label="City or ZIP" value="'+esc(q.where||"")+'" autocomplete="off"><datalist id="cities">'+F.cities.map(function(c){return '<option value="'+esc(c)+'">'}).join("")+'</datalist>'+
  '<button type="button" class="btn ghost ftoggle" id="ft" aria-expanded="false">Filters</button>'+
  '<div class="filters" id="fl">'+
  '<label><span>Min price</span><select name="min" aria-label="Minimum price">'+opts(PRICES,q.min,"Min price")+'</select></label>'+
  '<label><span>Max price</span><select name="max" aria-label="Maximum price">'+opts(PRICES,q.max,"Max price")+'</select></label>'+
  '<label><span>Beds</span><select name="beds" aria-label="Bedrooms">'+opts([[1,"1+ bd"],[2,"2+ bd"],[3,"3+ bd"],[4,"4+ bd"],[5,"5+ bd"]],q.beds,"Any beds")+'</select></label>'+
  '<label><span>Baths</span><select name="baths" aria-label="Bathrooms">'+opts([[1,"1+ ba"],[1.5,"1.5+ ba"],[2,"2+ ba"],[3,"3+ ba"]],q.baths,"Any baths")+'</select></label>'+
  '<label><span>Home type</span><select name="type" aria-label="Home type">'+opts(F.types,q.type,"Any type")+'</select></label>'+
  '<label><span>Status</span><select name="status" aria-label="Status">'+opts([["active","Active"],["coming_soon","Coming Soon"]],q.status==="all"?"":q.status,"Any status")+'</select></label>'+
  '<label><span>Sort</span><select name="sort" aria-label="Sort">'+opts([["price_asc","Price ↑"],["price_desc","Price ↓"]],q.sort==="new"?"":q.sort,"Newest")+'</select></label>'+
  '</div></form>';
}
function legal(){
  return '<section class="legal" aria-label="Listing data notices">'+
  '<div class="src"><span class="logo" data-slot="mlsgrid-idx-icon">'+(LOGO?'<img src="'+esc(LOGO)+'" alt="MLS GRID">':'MLS GRID')+'</span><span>'+esc(N.source)+'</span></div>'+
  '<p><b>Data last updated: '+esc(N.asOf)+'.</b> '+esc(N.basedOn)+'</p>'+
  '<p>'+esc(N.personalUse)+'</p><p>'+esc(N.variousParticipants)+'</p><p>'+esc(N.excluded)+'</p><p>'+esc(N.scraping)+'</p>'+
  '<p><b>Copyright (DMCA) notice.</b> '+esc(N.dmca1)+'</p><p>'+esc(N.dmca2)+'</p><p>'+esc(N.accuracy)+'</p>'+
  '<p><b>Privacy note.</b> This site saves basic search and listing activity (the areas and price ranges you search and the homes you view) so '+esc(A.name.split(" ")[0])+' can follow up with homes that fit. It uses an anonymous ID stored in your browser, not advertising cookies, and activity is deleted after 90 days.</p>'+
  '<p>'+esc(A.name)+', '+esc(A.brokerage)+'. Equal Housing Opportunity.</p>'+'<div class="kw-broker"><img src="/kw-onechicago-logo.png" alt="Keller Williams ONEChicago" width="240" height="63" loading="lazy"><p>Keller Williams ONEChicago, Chicago, IL<br>Each Office Is Independently Owned and Operated</p></div>'+'<p class="by">Search tools by CloseAssist.</p></section>';
}
function filterSummary(q){var p=[];p.push(q.where?q.where.replace(/\\b([a-z])/g,function(m){return m.toUpperCase()}):"All areas");function k(n){n=Number(n);return n>=1e6?"$"+(Math.round(n/1e5)/10)+"M":"$"+Math.round(n/1000)+"k"}if(q.min&&q.max)p.push(k(q.min)+"–"+k(q.max));else if(q.min)p.push(k(q.min)+"+");else if(q.max)p.push("up to "+k(q.max));if(Number(q.beds))p.push(q.beds+"+ bd");if(Number(q.baths))p.push(q.baths+"+ ba");if(q.type)p.push(q.type);if(q.status==="coming_soon")p.push("Coming Soon");else if(q.status==="active")p.push("Active");return p.join(" · ")}
function alertBox(){
  return '<section class="alertbox" id="alertBox" hidden aria-label="Save this search"><h2>Save this search</h2><p class="sum">We\\'ll email you new homes, new prices and status changes for: <b id="alertSum">'+esc(filterSummary(state.q))+'</b>. One email a day at most.</p>'+
  '<form id="af" novalidate><div class="hp" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div>'+
  '<div class="row"><label>Name<input name="name" autocomplete="name" maxlength="120"></label><label>Email<input name="email" type="email" autocomplete="email" required maxlength="160"></label></div>'+
  '<label class="consent"><input type="checkbox" name="emailOptIn"> <span>'+esc(B.alerts.optInText)+'</span></label>'+
  '<label class="consent"><input type="checkbox" name="smsConsent"> <span>'+esc(B.alerts.smsText)+'</span></label>'+
  '<label class="sms" hidden>Mobile phone<input name="phone" type="tel" autocomplete="tel" maxlength="30"></label>'+
  '<button class="btn" type="submit" id="as">Save this search</button><div class="err" id="ae" role="alert"></div></form></section>';
}
function wireAlerts(){
  var b=document.getElementById("alertBtn");if(!b)return;
  var box=document.getElementById("alertBox"),f=document.getElementById("af"),started=Date.now();
  b.addEventListener("click",function(){box.hidden=!box.hidden;b.setAttribute("aria-expanded",!box.hidden);if(!box.hidden)f.elements.email.focus()});
  f.elements.smsConsent.addEventListener("change",function(){f.querySelector(".sms").hidden=!f.elements.smsConsent.checked});
  f.addEventListener("submit",function(e){
    e.preventDefault();var err=document.getElementById("ae");err.textContent="";
    var v={action:"save_search",agent:A.slug,visitorId:VID,linkToken:LT||undefined,filters:state.q,name:f.elements.name.value,email:f.elements.email.value,phone:f.elements.phone.value,emailOptIn:f.elements.emailOptIn.checked,smsConsent:f.elements.smsConsent.checked,website:f.elements.website.value,startedAt:started};
    if(!v.email.trim()){err.textContent="Please add your email.";return}
    if(!v.emailOptIn){err.textContent="Please check the box so we can email you.";return}
    var s=document.getElementById("as");s.disabled=true;s.textContent="Saving…";
    fetch("/api/idx",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(v)}).then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})}).then(function(x){
      if(!x.ok)throw new Error(x.j&&x.j.error||"Couldn't save. Please try again.");
      box.innerHTML='<div class="ok">Saved! We\\'ll email you when homes match '+esc(filterSummary(v.filters))+'. '+esc(A.name)+' can help any time.</div>';b.remove();
    }).catch(function(e2){s.disabled=false;s.textContent="Save this search";err.textContent=e2.message});
  });
}
function staleNote(){return B.stale?'<div class="notice">Listing data is being refreshed right now. Please check back shortly.</div>':""}
function renderList(){
  document.title="Homes for sale — "+A.name+", "+A.brokerage;
  var toggle=B.mapEnabled?'<span class="vtoggle" role="group" aria-label="Results view"><button type="button" id="vlist" aria-pressed="'+(state.view!=="map")+'">List</button><button type="button" id="vmap" aria-pressed="'+(state.view==="map")+'">Map</button></span>':"";
  var html=searchForm()+staleNote()+'<div class="bar"><div class="count" aria-live="polite">'+(state.total===1?"1 home":fmtNum(state.total)+" homes")+'</div><div class="barbtns">'+(B.alerts?'<button type="button" class="btn ghost" id="alertBtn" aria-expanded="false" aria-controls="alertBox">✉ Email me new matches</button>':"")+(B.mapEnabled?'<button type="button" class="btn ghost" id="sharesearch">Share search</button>':"")+toggle+'</div></div>'+(B.alerts?alertBox():"");
  if(B.mapEnabled)html+='<div id="mapwrap" hidden><div id="map" aria-label="Map of homes for sale"></div><div class="mapnote">Map © OpenStreetMap contributors. Pins appear only for homes whose sellers allow the address to be shown.</div></div>';
  html+=state.results.length?'<div class="grid" id="grid">'+state.results.map(card).join("")+'</div>':'<div class="empty">No homes match these filters yet. Try a wider price range or another city.</div>';
  if(state.results.length<state.total) html+='<div class="more"><button class="btn" id="more">Show more homes</button></div>';
  app.innerHTML=html+legal();
  wireList();wireAlerts();
}
function qs(q){var p=new URLSearchParams();Object.keys(q).forEach(function(k){var v=q[k];if(v!==""&&v!=null&&!(k==="status"&&v==="all")&&!(k==="sort"&&v==="new")&&!(k==="page"))p.set(k,v)});var s=p.toString();return s?"?"+s:""}
function api(params){var p=new URLSearchParams(params);p.set("agent",A.slug);return fetch("/api/idx?"+p.toString(),{headers:{Accept:"application/json"}}).then(function(r){if(!r.ok)throw new Error(r.status===429?"Too many searches — please wait a minute.":"Couldn't load homes right now.");return r.json()})}
var tmr;
function runSearch(push){
  var f=document.getElementById("sf"),q={};
  ["where","min","max","beds","baths","type","status","sort"].forEach(function(k){q[k]=f.elements[k].value.trim()});
  if(!q.status)q.status="all"; if(!q.sort)q.sort="new";
  state.q=q;
  if(push)history.replaceState({v:"list"},"",BASE+qs(q));
  api(Object.assign({},q,{page:1})).then(function(d){state.results=d.results;state.total=d.total;state.page=1;B.stale=d.stale;trackSearch(q,d.total);var g=document.activeElement&&document.activeElement.name;renderList();if(g){var el=document.getElementById("sf").elements[g];if(el){el.focus();if(el.setSelectionRange&&el.value)el.setSelectionRange(el.value.length,el.value.length)}}}).catch(function(e){alert(e.message)});
}
function wireList(){
  var f=document.getElementById("sf");
  f.addEventListener("submit",function(e){e.preventDefault();runSearch(true)});
  f.addEventListener("change",function(e){if(e.target.name!=="where")runSearch(true)});
  f.elements.where.addEventListener("input",function(){clearTimeout(tmr);tmr=setTimeout(function(){runSearch(true)},350)});
  var t=document.getElementById("ft");t.addEventListener("click",function(){var fl=document.getElementById("fl");var o=fl.classList.toggle("open");t.setAttribute("aria-expanded",o)});
  var m=document.getElementById("more");
  if(m)m.addEventListener("click",function(){m.disabled=true;m.textContent="Loading…";api(Object.assign({},state.q,{page:state.page+1})).then(function(d){state.page=d.page;state.results=state.results.concat(d.results);state.total=d.total;var g=document.getElementById("grid");var start=g.children.length;g.insertAdjacentHTML("beforeend",d.results.map(function(c,i){return card(c,start+i+9)}).join(""));if(state.results.length>=state.total)m.parentNode.remove();else{m.disabled=false;m.textContent="Show more homes"}}).catch(function(e){m.disabled=false;m.textContent="Show more homes";alert(e.message)})});
  app.querySelectorAll("a.c").forEach(function(el){el.addEventListener("click",function(e){if(e.metaKey||e.ctrlKey||e.shiftKey)return;e.preventDefault();B.listScroll=window.scrollY;openListing(el.getAttribute("data-id"),true)})});
  var ss=document.getElementById("sharesearch");
  if(ss)ss.addEventListener("click",function(){shareLink(document.title,location.origin+BASE+qs(state.q))});
  var vl=document.getElementById("vlist"),vm=document.getElementById("vmap");
  if(vl)vl.addEventListener("click",enterList);
  if(vm)vm.addEventListener("click",enterMap);
  if(state.view==="map")enterMap();
}
var mapObj=null,mapMarkers=[];
function clearMarkers(){mapMarkers.forEach(function(m){m.remove()});mapMarkers=[]}
function pinPopup(p){
  var f=[p.beds!=null?p.beds+" bd":"",p.baths!=null?bathTxt(p.baths)+" ba":""].filter(Boolean).join(" · ");
  return '<div class="map-pop"><div class="pp">'+money(p.price)+'</div><div>'+esc(p.city)+'</div>'+(f?'<div>'+esc(f)+'</div>':"")+'<div>MLS #'+esc(p.id)+' · Listed by '+esc(p.office)+'</div><div style="margin-top:6px"><a href="'+BASE+"/"+encodeURIComponent(p.id)+'">View details</a></div></div>';
}
function loadPins(){
  if(!mapObj)return;
  api(Object.assign({},state.q,{map:1})).then(function(d){
    if(!mapObj)return;
    clearMarkers();
    var pts=[];
    (d.pins||[]).forEach(function(p){
      var el=document.createElement("button");
      el.className="pin"+(p.status==="coming_soon"?" cs":"");el.type="button";
      el.textContent=p.price==null?"Home":"$"+Math.round(p.price/1000)+"k";
      el.setAttribute("aria-label","Home in "+p.city+", "+money(p.price));
      var mk=new maplibregl.Marker({element:el}).setLngLat([p.lng,p.lat]).setPopup(new maplibregl.Popup({offset:18}).setHTML(pinPopup(p)));
      mk.addTo(mapObj);mapMarkers.push(mk);pts.push([p.lng,p.lat]);
    });
    if(pts.length===1)mapObj.easeTo({center:pts[0],zoom:12});
    else if(pts.length>1){var b=pts.reduce(function(bb,pt){return bb.extend(pt)},new maplibregl.LngLatBounds(pts[0],pts[0]));mapObj.fitBounds(b,{padding:44,maxZoom:13})}
  }).catch(function(){});
}
function enterMap(){
  state.view="map";
  var w=document.getElementById("mapwrap");if(!w)return;
  w.hidden=false;
  var g=document.getElementById("grid");if(g)g.hidden=true;
  var e=app.querySelector(".empty");if(e)e.hidden=true;
  var mo=app.querySelector(".more");if(mo)mo.hidden=true;
  var vl=document.getElementById("vlist"),vm=document.getElementById("vmap");
  if(vl)vl.setAttribute("aria-pressed","false");if(vm)vm.setAttribute("aria-pressed","true");
  if(!window.maplibregl){w.insertAdjacentHTML("beforeend",'<div class="notice">The map could not load. The list view still has every home.</div>');return}
  if(mapObj){try{mapObj.remove()}catch(_){ }mapObj=null}
  mapObj=new maplibregl.Map({container:"map",style:{version:8,sources:{osm:{type:"raster",tiles:["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],tileSize:256,attribution:"© OpenStreetMap contributors"}},layers:[{id:"osm",type:"raster",source:"osm"}]},center:[-88.45,42.15],zoom:9});
  mapObj.addControl(new maplibregl.NavigationControl({showCompass:false}));
  mapObj.on("load",loadPins);
}
function enterList(){
  state.view="list";
  var w=document.getElementById("mapwrap");if(w)w.hidden=true;
  var g=document.getElementById("grid");if(g)g.hidden=false;
  var e=app.querySelector(".empty");if(e)e.hidden=false;
  var mo=app.querySelector(".more");if(mo)mo.hidden=false;
  var vl=document.getElementById("vlist"),vm=document.getElementById("vmap");
  if(vl)vl.setAttribute("aria-pressed","true");if(vm)vm.setAttribute("aria-pressed","false");
}
function openListing(id,push){
  app.innerHTML='<div class="empty">Loading…</div>';
  api({listing:id}).then(function(d){if(push)history.pushState({v:"detail",id:id},"",BASE+"/"+encodeURIComponent(id));B.stale=d.stale;renderDetail(d.listing);window.scrollTo(0,0)}).catch(function(){app.innerHTML='<div class="empty">This home isn\\'t available on this site anymore. <a href="'+BASE+'">See all homes</a></div>'+legal()});
}
function renderDetail(c){
  if(!c){app.innerHTML='<div class="empty">This home isn\\'t available on this site anymore. <a href="'+BASE+'">See all homes</a></div>'+legal();return}
  trackView(c);
  document.title=(c.addressHidden?c.city:[c.street,c.city].filter(Boolean).join(", "))+" — "+A.brokerage;
  var gal=c.photos&&c.photos.length?c.photos.map(function(u,i){return '<img src="'+esc(u)+'" alt="Photo '+(i+1)+' of '+c.photos.length+'" '+(i?'loading="lazy"':'fetchpriority="high"')+' decoding="async">'}).join(""):'<div class="ph"><span>Photos coming soon</span></div>';
  var facts=[[c.beds,"Beds"],[c.baths!=null?bathTxt(c.baths):null,"Baths"],[c.sqft?fmtNum(c.sqft):null,"Sq ft"],[c.yearBuilt,"Built"]].filter(function(x){return x[0]!=null&&x[0]!==""}).map(function(x){return '<div><b>'+esc(x[0])+'</b><span>'+x[1]+'</span></div>'}).join("");
  var dl=[["Home type",c.type],["Full baths",c.bathsFull],["Half baths",c.bathsHalf],["Lot size",c.lotSqft?fmtNum(c.lotSqft)+" sq ft":""],["Garage spaces",c.garage]].filter(function(x){return x[1]!=null&&x[1]!==""}).map(function(x){return '<dt>'+x[0]+'</dt><dd>'+esc(x[1])+'</dd>'}).join("");
  var contact=[A.phone?'<a href="tel:'+esc(A.phone.replace(/[^\\d+]/g,""))+'">'+esc(A.phone)+'</a>':"",A.email?'<a href="mailto:'+esc(A.email)+'">'+esc(A.email)+'</a>':""].filter(Boolean).join(" · ");
  var today=new Date();var iso=new Date(today.getTime()-today.getTimezoneOffset()*60000).toISOString().slice(0,10);
  app.innerHTML='<a class="back" href="'+BASE+qs(state.q)+'" id="back">← All homes</a>'+staleNote()+
  '<div class="gal" aria-label="Photos">'+gal+'</div>'+
  (B.portal?'<div class="savebar"><button type="button" class="btn ghost" id="favBtn" data-id="'+esc(c.id)+'" aria-pressed="false">♡ Save this home</button><span class="muted" id="favMsg" role="status"></span></div><form id="noteForm" hidden><label>My note (only you and '+esc(A.name.split(" ")[0])+' can see it)<textarea name="text" rows="2" maxlength="1000"></textarea></label><div><button class="btn ghost" type="submit">Save note</button> <span class="muted" id="noteMsg"></span></div></form>':"")+
  '<div class="cols"><div>'+
   '<div class="dh"><div>'+statusChip(c).replace("chip","chip static")+'</div><div class="pr">'+money(c.price)+'</div><div class="ad">'+addr(c)+'</div><div class="ft">'+place(c)+'</div></div>'+
   (B.mapEnabled?'<button type="button" class="btn ghost dshare" data-share="'+esc(c.id)+'">Share this home</button>':"")+
   '<div class="facts">'+facts+'</div>'+
   '<div class="box credit" aria-label="Listing information"><div><b>Status:</b> '+(c.status==="coming_soon"?"Coming Soon":"Active")+'</div><div><b>MLS #:</b> '+esc(c.id)+'</div><div><b>Listing courtesy of:</b> '+esc(c.office)+'</div><div><b>Questions:</b> '+esc(A.name)+', '+esc(A.brokerage)+(contact?' · '+contact:"")+'</div></div>'+
   (c.remarks?'<div class="box" style="margin-top:14px"><h2>From the listing</h2><div class="remarks">'+esc(c.remarks)+'</div></div>':"")+
   (dl?'<div class="box" style="margin-top:14px"><h2>Details</h2><dl>'+dl+'</dl></div>':"")+
  '</div><aside class="box" id="lead"><div class="tabs" role="tablist"><button role="tab" aria-selected="true" data-k="ask">Ask about this home</button><button role="tab" aria-selected="false" data-k="showing">Schedule a showing</button></div>'+
   '<form id="lf" novalidate><input type="hidden" name="kind" value="ask"><div class="hp" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div>'+
   '<label>Name<input name="name" autocomplete="name" required maxlength="120"></label>'+
   '<div class="row"><label>Email<input name="email" type="email" autocomplete="email" maxlength="160"></label><label>Phone<input name="phone" type="tel" autocomplete="tel" maxlength="30"></label></div>'+
   '<div class="row sh" hidden><label>Preferred day<input name="date" type="date" min="'+iso+'"></label><label>Time<select name="time"><option value="any">Any time</option><option value="morning">Morning</option><option value="afternoon">Afternoon</option><option value="evening">Evening</option></select></label></div>'+
   '<label><span id="ml">Your question</span><textarea name="message" rows="3" maxlength="1000" placeholder="What would you like to know?"></textarea></label>'+
   '<label class="consent"><input type="checkbox" name="consent"> <span>'+esc(B.consentText)+'</span></label>'+
   '<button class="btn" type="submit" id="ls">Send</button><div class="err" id="le" role="alert"></div></form></aside></div>'+legal();
  wireDetail(c);
}
function wireFav(c){
  var b=document.getElementById("favBtn");if(!b)return;var msg=document.getElementById("favMsg"),signed=false,on=false;
  function paint(){b.textContent=on?"♥ Saved":"♡ Save this home";b.classList.toggle("on",on);b.classList.toggle("ghost",!on);b.setAttribute("aria-pressed",on)}
  function p(body){body.agent=A.slug;body.visitorId=VID;if(LT)body.linkToken=LT;return fetch("/api/idx",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){saveLT(j);if(!r.ok){var e=new Error(j.error||"Couldn't save.");e.status=r.status;throw e}return j})})}
  var nf=document.getElementById("noteForm");
  nf.addEventListener("submit",function(e){e.preventDefault();p({action:"portal_note",listing:c.id,text:nf.elements.text.value}).then(function(){document.getElementById("noteMsg").textContent="Saved"}).catch(function(er){document.getElementById("noteMsg").textContent=er.message})});
  p({action:"portal_state",listing:c.id}).then(function(j){signed=j.signedIn;on=j.favs.indexOf(c.id)>=0;paint();if(signed){msg.innerHTML='<a href="'+BASE+'/account">My homes</a>';nf.hidden=false;nf.elements.text.value=j.note||""}}).catch(function(){});
  b.addEventListener("click",function(){
    if(!signed){msg.innerHTML='<a href="'+BASE+'/account">Sign in with your email</a> to save homes (no password).';return}
    b.disabled=true;p({action:"portal_fav",listing:c.id,on:!on}).then(function(j){on=j.on;paint();msg.innerHTML='<a href="'+BASE+'/account">My homes</a>'}).catch(function(e){msg.textContent=e.message}).then(function(){b.disabled=false});
  });
}
function wireDetail(c){wireFav(c);
  document.getElementById("back").addEventListener("click",function(e){e.preventDefault();history.pushState({v:"list"},"",BASE+qs(state.q));renderList();window.scrollTo(0,B.listScroll||0)});
  var f=document.getElementById("lf"),started=Date.now();
  document.querySelectorAll(".tabs button").forEach(function(b){b.addEventListener("click",function(){document.querySelectorAll(".tabs button").forEach(function(x){x.setAttribute("aria-selected",x===b)});var k=b.getAttribute("data-k");f.elements.kind.value=k;f.querySelector(".sh").hidden=k!=="showing";document.getElementById("ml").textContent=k==="showing"?"Anything we should know? (optional)":"Your question"})});
  f.addEventListener("submit",function(e){
    e.preventDefault();var err=document.getElementById("le");err.textContent="";
    var v={action:f.elements.kind.value,agent:A.slug,visitorId:VID,linkToken:LT||undefined,listing:c.id,name:f.elements.name.value,email:f.elements.email.value,phone:f.elements.phone.value,message:f.elements.message.value,date:f.elements.date.value,time:f.elements.time.value,consent:f.elements.consent.checked,website:f.elements.website.value,startedAt:started};
    if(!v.name.trim()){err.textContent="Please add your name.";return}
    if(!v.email.trim()&&!v.phone.trim()){err.textContent="Please add an email or phone so we can reply.";return}
    var s=document.getElementById("ls");s.disabled=true;s.textContent="Sending…";
    fetch("/api/idx",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(v)}).then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})}).then(function(x){
      if(!x.ok)throw new Error(x.j&&x.j.error||"Couldn't send. Please try again.");
      document.getElementById("lead").innerHTML='<div class="ok">Thanks! '+esc(A.name)+' got your '+(v.action==="showing"?"showing request":"question")+' and will reply soon.</div>';
    }).catch(function(e2){s.disabled=false;s.textContent="Send";err.textContent=e2.message});
  });
}
window.addEventListener("popstate",function(e){var m=location.pathname.slice(BASE.length+1);if(m){openListing(decodeURIComponent(m),false)}else{renderList()}});
if(B.view==="detail")renderDetail(B.detail);else{renderList();trackSearch(state.q,state.total)}
})();
</script>
</body>
</html>`;
}
