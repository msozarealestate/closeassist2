// The client's own page at /homes/<agent>/account (flag IDX_PORTAL_ENABLED).
// Original design and wording; plain CSS/JS, no external scripts or fonts.
// The HTML is the same for everyone (no personal data in it); the page asks
// /api/idx (POST portal_*) for the signed-in client's data.
import { safeJson } from "./idx-page.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function renderPortalPage(boot) {
  const a = boot.agent;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="robots" content="noindex" /><title>My homes — ${esc(a.name)}, ${esc(a.brokerage)}</title>
<style>
:root{--ink:#1d2b2a;--ink2:#3b4a48;--accent:#c8553d;--paper:#f7f5f0;--card:#fff;--line:#e4dfd5;--soft:#eef3f1;--good:#2f6f5e}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--ink)}button,input,select,textarea{font:inherit;color:inherit}
.top{background:var(--ink);color:#fff;padding:16px 18px 14px}.top .in{max-width:1000px;margin:0 auto;display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.brk{font-size:22px;font-weight:800;line-height:1.15}.who{font-size:14px;opacity:.9}
.top a{background:#fff;color:var(--ink);text-decoration:none;font-weight:700;font-size:14px;border-radius:999px;padding:8px 14px}
.wrap{max-width:1000px;margin:0 auto;padding:18px 16px 40px}
h1{font-size:24px;margin:4px 0 2px}h2{font-size:18px;margin:0 0 8px}
.sub{color:var(--ink2);margin:0 0 14px}
.box{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin:0 0 14px}
.btn{border:0;border-radius:10px;background:var(--accent);color:#fff;font-weight:700;padding:9px 14px;min-height:42px;cursor:pointer}
.btn.ghost{background:var(--soft);color:var(--ink)}.btn.sm{min-height:36px;padding:6px 11px;font-size:14px}.btn.danger{background:#fff;color:#a33;border:1px solid #e3b9b4}
input,select,textarea{border:1px solid var(--line);border-radius:10px;padding:9px 11px;background:#fff;width:100%;min-height:42px}
label{font-size:13px;font-weight:700;display:grid;gap:4px}
form{display:grid;gap:8px}.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}
.consent{display:flex;gap:8px;align-items:flex-start;font-weight:400;font-size:12.5px;line-height:1.45}.consent input{width:auto;min-height:auto;margin-top:3px}
.ok{background:#e8f4ef;border:1px solid #b9dccd;border-radius:10px;padding:10px 12px;font-weight:700;color:var(--good)}
.err{color:#a33;font-weight:700;font-size:14px}.muted{color:var(--ink2);font-size:13.5px}
.item{display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;border-top:1px solid var(--line);padding:10px 0}.item:first-of-type{border-top:0}
.acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.acts select{width:auto}
.grid{display:grid;gap:14px;grid-template-columns:1fr}@media(min-width:700px){.grid{grid-template-columns:1fr 1fr}}
.c{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column}
.ph{aspect-ratio:3/2;background:linear-gradient(135deg,#dfe7e4,#efe9df);display:flex;align-items:center;justify-content:center;color:var(--ink2);font-size:13px}.ph img{width:100%;height:100%;object-fit:cover;display:block}
.cb{padding:10px 12px 12px;display:grid;gap:4px}.pr{font-size:21px;font-weight:800}.lo{font-size:13.5px;border-top:1px solid var(--line);margin-top:4px;padding-top:6px}
.chip{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:2px 10px;font-weight:800;font-size:12px;background:#fff}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.legal{margin-top:26px;border-top:2px solid var(--line);padding-top:16px;display:grid;gap:10px;font-size:13px}.legal p{margin:0}.kw-broker{display:grid;gap:6px;justify-items:start;margin-top:6px}.kw-broker img{width:200px;max-width:100%;height:auto;display:block}
.logo{display:inline-flex;border:2px solid var(--ink);border-radius:6px;padding:3px 8px;font-weight:900;font-size:12px;letter-spacing:.06em}
</style></head><body>
<header class="top"><div class="in"><div><div class="brk">${esc(a.brokerage)}</div><div class="who">${esc(a.name)} · My homes</div></div><a href="/homes/${encodeURIComponent(a.slug)}">Search homes</a></div></header>
<main class="wrap" id="app"><div class="box">Loading…</div></main>
<script id="boot" type="application/json">${safeJson(boot)}</script>
<script>
(function(){
"use strict";
var B=JSON.parse(document.getElementById("boot").textContent),A=B.agent,N=B.notices,BASE="/homes/"+encodeURIComponent(A.slug),app=document.getElementById("app");
var ME=null,started=Date.now();
// Same anonymous visitorId + linking-only token as /homes (localStorage, so
// they survive the withsoza proxy that strips the session cookie). The token
// only attributes activity to the contact; it never signs anyone in.
var VID=null,LT="";
try{
  VID=localStorage.getItem("ca-idx-visitor");
  if(!VID||!/^[A-Za-z0-9_-]{16,80}$/.test(VID)){VID=(window.crypto&&crypto.randomUUID)?crypto.randomUUID():"v"+Date.now().toString(36)+Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2);localStorage.setItem("ca-idx-visitor",VID)}
  var ltm=/(?:^|[#&])ca-lt=([A-Za-z0-9_.-]{10,160})/.exec(location.hash||"");
  if(ltm){LT=ltm[1];localStorage.setItem("ca-idx-link-"+A.slug,LT);try{history.replaceState(null,"",location.pathname+location.search)}catch(_){}}
  else LT=localStorage.getItem("ca-idx-link-"+A.slug)||"";
}catch(_){}
function saveLT(j){try{if(j&&j.linkToken){LT=j.linkToken;localStorage.setItem("ca-idx-link-"+A.slug,LT)}}catch(_){}}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function money(n){return n==null?"Price not listed":"$"+Number(n).toLocaleString("en-US")}
function post(body){body.agent=A.slug;if(VID)body.visitorId=VID;if(LT)body.linkToken=LT;return fetch("/api/idx",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){saveLT(j);if(!r.ok){var e=new Error(j.error||"Something went wrong.");e.code=j.code;e.status=r.status;throw e}return j})})}
function legal(){return '<section class="legal" aria-label="Listing data notices"><div><span class="logo">MLS GRID</span> <b>'+esc(N.source)+'</b></div><p><b>Data last updated: '+esc(N.asOf)+'.</b> '+esc(N.basedOn)+'</p><p>'+esc(N.personalUse)+'</p><p>'+esc(N.variousParticipants)+'</p><p>'+esc(N.excluded)+'</p><p>'+esc(N.scraping)+'</p><p><b>Copyright (DMCA) notice.</b> '+esc(N.dmca1)+'</p><p>'+esc(N.dmca2)+'</p><p>'+esc(N.accuracy)+'</p><p>'+esc(A.name)+', '+esc(A.brokerage)+'. Equal Housing Opportunity.</p>'+'<div class="kw-broker"><img src="/kw-onechicago-logo.png" alt="Keller Williams ONEChicago" width="240" height="63" loading="lazy"><p>Keller Williams ONEChicago, Chicago, IL<br>Each Office Is Independently Owned and Operated</p></div>'+'</section>'}
function signedOut(msg){
  app.innerHTML='<h1>Your saved homes</h1><p class="sub">Searching stays open to everyone. Sign in with your email to keep saved searches, favorite homes and notes in one place. No password: we email you a one-time link.</p>'+
  '<div class="box" id="lb">'+(msg?'<div class="err" role="alert">'+esc(msg)+'</div>':'')+'<form id="lf" novalidate><div class="hp" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div><label>Email<input name="email" type="email" autocomplete="email" required maxlength="160"></label><button class="btn" type="submit" id="ls">Email me a sign-in link</button><div class="err" id="le" role="alert"></div></form></div>'+legal();
  var f=document.getElementById("lf");
  f.addEventListener("submit",function(e){e.preventDefault();var err=document.getElementById("le");err.textContent="";var em=f.elements.email.value.trim();if(!em){err.textContent="Please enter your email.";return}
    var s=document.getElementById("ls");s.disabled=true;s.textContent="Sending…";
    post({action:"portal_link",email:em,website:f.elements.website.value,startedAt:started}).then(function(){document.getElementById("lb").innerHTML='<div class="ok">Check your email. If that address is right, a sign-in link is on its way. It works once and expires in 20 minutes.</div>'}).catch(function(e2){s.disabled=false;s.textContent="Email me a sign-in link";err.textContent=e2.message})});
}
function filterForm(s,id){
  var f=(s&&s.filters)||{};
  return '<form class="ef" data-id="'+esc(id||"")+'" novalidate><label>Name<input name="name" maxlength="80" value="'+esc(s?s.name:"")+'" placeholder="e.g. Starter homes in Woodstock"></label>'+
  '<div class="row"><label>City or ZIP<input name="where" maxlength="60" value="'+esc(f.where||"")+'"></label><label>Min price<input name="min" type="number" min="0" step="10000" value="'+esc(f.min||"")+'"></label><label>Max price<input name="max" type="number" min="0" step="10000" value="'+esc(f.max||"")+'"></label></div>'+
  '<div class="row"><label>Beds (min)<select name="beds">'+["","1","2","3","4","5"].map(function(v){return '<option value="'+v+'"'+(String(f.beds||"")===v?" selected":"")+'>'+(v||"Any")+'</option>'}).join("")+'</select></label>'+
  '<label>Baths (min)<select name="baths">'+["","1","1.5","2","3"].map(function(v){return '<option value="'+v+'"'+(String(f.baths||"")===v?" selected":"")+'>'+(v||"Any")+'</option>'}).join("")+'</select></label>'+
  '<label>Status<select name="status">'+[["all","Active + Coming Soon"],["active","Active"],["coming_soon","Coming Soon"]].map(function(v){return '<option value="'+v[0]+'"'+((f.status||"all")===v[0]?" selected":"")+'>'+v[1]+'</option>'}).join("")+'</select></label>'+
  '<label>Emails<select name="frequency">'+[["daily","Daily digest"],["weekly","Weekly (Mondays)"],["paused","Paused"]].map(function(v){return '<option value="'+v[0]+'"'+(((s&&s.frequency)||"daily")===v[0]?" selected":"")+'>'+v[1]+'</option>'}).join("")+'</select></label></div>'+
  '<div class="acts"><button class="btn sm" type="submit">Save search</button><button class="btn sm ghost" type="button" data-cancel>Cancel</button></div></form>';
}
function favCard(f){
  if(f.gone)return '<div class="c"><div class="cb"><div class="pr" style="font-size:17px">No longer listed on our site</div><div class="muted">MLS #'+esc(f.id)+'</div>'+noteBlock(f)+'<div class="acts"><button class="btn sm danger" data-unfav="'+esc(f.id)+'">Remove</button></div></div></div>';
  var c=f.card,addr=c.addressHidden?"Address not shown at the seller's request":esc(c.street);
  var facts=[c.beds!=null?c.beds+" bd":"",c.baths!=null?(Math.round(c.baths*2)/2)+" ba":"",c.sqft?Number(c.sqft).toLocaleString("en-US")+" sq ft":""].filter(Boolean).join(" · ");
  return '<div class="c"><a class="ph" href="'+BASE+'/'+encodeURIComponent(c.id)+'">'+(c.photo?'<img src="'+esc(c.photo)+'" alt="'+esc((c.addressHidden?c.city:c.street)+" exterior")+'" loading="lazy">':'<span>Photo coming soon</span>')+'</a><div class="cb"><div><span class="chip">'+(c.status==="coming_soon"?"Coming Soon":"Active")+'</span></div><div class="pr">'+money(c.price)+'</div><div><b>'+addr+'</b></div><div class="muted">'+esc([c.city,(c.state||"")+(c.zip?" "+c.zip:"")].filter(Boolean).join(", "))+'</div><div class="muted">'+esc(facts)+'</div><div class="lo">MLS #'+esc(c.id)+' · Listed by '+esc(c.office)+'</div>'+noteBlock(f)+
  '<div class="acts"><button class="btn sm" data-show="'+esc(c.id)+'">Request a showing</button><button class="btn sm danger" data-unfav="'+esc(c.id)+'">Remove</button></div><div class="sf" data-sf="'+esc(c.id)+'" hidden></div></div></div>';
}
function noteBlock(f){return '<form class="nf" data-note="'+esc(f.id)+'"><label>My note (only you and '+esc(A.name.split(" ")[0])+' can see it)<textarea name="text" rows="2" maxlength="1000">'+esc(f.note?f.note.text:"")+'</textarea></label><div class="acts"><button class="btn sm ghost" type="submit">Save note</button><span class="muted" data-nmsg></span></div></form>'}
function render(){
  var m=ME,al=m.alerts;
  var h='<h1>Hi'+(m.first?", "+esc(m.first):"")+'</h1><p class="sub">Signed in as '+esc(m.email)+'. <button class="btn sm ghost" id="out">Sign out</button></p><div class="err" id="ge" role="alert"></div>';
  h+='<section class="box"><h2>Saved searches</h2>'+(m.searches.length?m.searches.map(function(s){return '<div class="item" data-s="'+esc(s.id)+'"><div><b>'+esc(s.name)+'</b><div class="muted">'+esc(s.summary)+' · '+({daily:"Daily digest",weekly:"Weekly",paused:"Paused"}[s.frequency]||s.frequency)+'</div><a class="muted" href="'+esc(s.url)+'">See these homes</a></div><div class="acts"><button class="btn sm ghost" data-edit="'+esc(s.id)+'">Edit</button><button class="btn sm ghost" data-pause="'+esc(s.id)+'">'+(s.frequency==="paused"?"Resume":"Pause")+'</button><button class="btn sm danger" data-del="'+esc(s.id)+'">Delete</button></div><div style="width:100%" data-ef="'+esc(s.id)+'" hidden></div></div>'}).join(""):'<p class="muted">No saved searches yet.</p>')+
   '<div style="margin-top:8px"><button class="btn sm" id="addS">+ New saved search</button><div id="newS" hidden style="margin-top:8px"></div></div></section>';
  h+='<section class="box"><h2>Email alerts</h2><p class="muted">'+(al.ok?'You get new homes, new prices and status changes for your saved searches by email. <button class="btn sm ghost" id="alOff">Turn off</button>':'Alerts are off: '+esc(al.text)+'.')+'</p>'+(al.ok?'':'<label class="consent"><input type="checkbox" id="alOpt"> <span>'+esc(al.optInText)+'</span></label><button class="btn sm" id="alOn" style="margin-top:8px">Turn on email alerts</button>')+'</section>';
  h+='<section class="box"><h2>Saved homes</h2>'+(m.favorites.length?'<div class="grid">'+m.favorites.map(favCard).join("")+'</div>':'<p class="muted">Nothing saved yet. Open a home and tap “Save this home”.</p>')+'</section>';
  if(m.showings.length)h+='<section class="box"><h2>Showing requests</h2>'+m.showings.map(function(s){return '<div class="item"><div><b>'+(s.available?esc(s.address):'No longer listed on our site')+'</b><div class="muted">MLS #'+esc(s.id)+' · asked '+new Date(s.at).toLocaleDateString("en-US",{month:"short",day:"numeric"})+'</div></div><span class="chip">Sent to '+esc(A.name.split(" ")[0])+'</span></div>'}).join("")+'</section>';
  app.innerHTML=h+legal();wire();
}
function refresh(j){ME=j.me;render()}
function gerr(e){var g=document.getElementById("ge");if(e&&e.status===401){ME=null;signedOut("Please sign in again.");return}if(g)g.textContent=e.message}
function wire(){
  document.getElementById("out").onclick=function(){post({action:"portal_logout"}).then(function(){ME=null;LT="";try{localStorage.removeItem("ca-idx-link-"+A.slug)}catch(_){}signedOut()})};
  var off=document.getElementById("alOff");if(off)off.onclick=function(){post({action:"portal_alerts",optIn:false}).then(refresh).catch(gerr)};
  var on=document.getElementById("alOn");if(on)on.onclick=function(){if(!document.getElementById("alOpt").checked){document.getElementById("ge").textContent="Please check the box so we can email you.";return}post({action:"portal_alerts",optIn:true}).then(refresh).catch(gerr)};
  function saveForm(f){var v=f.elements;return post({action:"portal_search_save",search:{id:f.getAttribute("data-id")||undefined,name:v.name.value,frequency:v.frequency.value,filters:{where:v.where.value,min:v.min.value,max:v.max.value,beds:v.beds.value,baths:v.baths.value,status:v.status.value}}}).then(refresh).catch(gerr)}
  document.getElementById("addS").onclick=function(){var n=document.getElementById("newS");n.hidden=false;n.innerHTML=filterForm(null,"")};
  app.addEventListener("submit",function(e){var f=e.target;if(f.classList.contains("ef")){e.preventDefault();saveForm(f)}
    if(f.classList.contains("nf")){e.preventDefault();var id=f.getAttribute("data-note");post({action:"portal_note",listing:id,text:f.elements.text.value}).then(function(){f.querySelector("[data-nmsg]").textContent="Saved"}).catch(gerr)}
    if(f.classList.contains("sh")){e.preventDefault();var id2=f.getAttribute("data-l");post({action:"portal_showing",listing:id2,date:f.elements.date.value,time:f.elements.time.value,message:f.elements.message.value}).then(function(){f.parentNode.innerHTML='<div class="ok">Sent. '+esc(A.name)+' will reply soon.</div>';return post({action:"portal_me"}).then(refreshKeep)}).catch(gerr)}});
  function refreshKeep(j){ME=j.me}
  app.addEventListener("click",function(e){
    var t=e.target.closest("button");if(!t)return;
    if(t.hasAttribute("data-cancel")){var p=t.closest("[data-ef],#newS");p.hidden=true;p.innerHTML=""}
    var ed=t.getAttribute("data-edit");if(ed){var s=ME.searches.filter(function(x){return x.id===ed})[0],box=app.querySelector('[data-ef="'+ed+'"]');box.hidden=false;box.innerHTML=filterForm(s,ed)}
    var ps=t.getAttribute("data-pause");if(ps){var s2=ME.searches.filter(function(x){return x.id===ps})[0];post({action:"portal_search_save",search:{id:ps,frequency:s2.frequency==="paused"?"daily":"paused"}}).then(refresh).catch(gerr)}
    var del=t.getAttribute("data-del");if(del&&confirm("Delete this saved search?"))post({action:"portal_search_delete",searchId:del}).then(refresh).catch(gerr);
    var uf=t.getAttribute("data-unfav");if(uf)post({action:"portal_fav",listing:uf,on:false}).then(function(){return post({action:"portal_me"})}).then(refresh).catch(gerr);
    var sh=t.getAttribute("data-show");if(sh){var b=app.querySelector('[data-sf="'+sh+'"]'),iso=new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);b.hidden=false;b.innerHTML='<form class="sh" data-l="'+esc(sh)+'" novalidate><div class="row"><label>Preferred day<input name="date" type="date" min="'+iso+'"></label><label>Time<select name="time"><option value="any">Any time</option><option value="morning">Morning</option><option value="afternoon">Afternoon</option><option value="evening">Evening</option></select></label></div><label>Anything we should know? (optional)<textarea name="message" rows="2" maxlength="1000"></textarea></label><button class="btn sm" type="submit">Send showing request</button></form>'}
  });
}
function start(){
  post({action:"portal_me"}).then(function(j){ME=j.me;render()}).catch(function(e){if(e.status===401)signedOut();else app.innerHTML='<div class="box err">'+esc(e.message)+'</div>'});
}
start();
})();
</script></body></html>`;
}
