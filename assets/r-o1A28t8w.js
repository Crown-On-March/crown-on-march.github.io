import"./modulepreload-polyfill-B5Qt9EMX.js";import{a as E,S as _}from"./client-config-DG3y5wNH.js";import{e as a,m as w}from"./core-RA_73t5P.js";import{D as P}from"./repairs-6ItpiFcT.js";/* empty css                     */import"./invoice-send-D5eM_zWc.js";const S=[["booked","تم الحجز","📅"],["received","استلمنا الجهاز","📥"],["repairing","قيد الإصلاح","🔧"],["ready","جاهز للاستلام","✅"],["delivered","تم التسليم","📦"]],B={approval:"بانتظار موافقتك على التكلفة",part:"بانتظار وصول قطعة الغيار"},d=document.getElementById("inv");async function I(s){const e=await fetch(`${E}/rest/v1/rpc/bp_repair_track`,{method:"POST",headers:{apikey:_,Authorization:`Bearer ${_}`,"Content-Type":"application/json"},body:JSON.stringify({a:{token:s}}),referrerPolicy:"no-referrer"});if(!e.ok)throw new Error(`HTTP ${e.status}`);return e.json()}const r=s=>{const e=String(s||"").replace("T"," "),n=e.slice(0,10).split("-");return n.length===3?`${n[2]}/${n[1]}/${n[0]}${e.length>10?` · ${e.slice(11,16)}`:""}`:e};function l(s){d.innerHTML=`<div class="gone"><img src="icon-color.png" alt=""><i>🔒</i><b>الرابط غير متاح</b>
<p>${s||"هذا الرابط غير صحيح أو أوقفه المحل. تواصل مع المحل لمعرفة حالة جهازك."}</p>
<p class="en" dir="ltr">This tracking link is not available. Please contact the shop.</p></div>`}function L({shop:s={},repair:e}){const n=t=>(e.history||[]).filter(i=>i.status===t).map(i=>i.at).pop(),p=S.map(t=>t[0]),T=e.status==="waiting"?"repairing":e.status,$=p.indexOf(T),k=S.filter(([t])=>t!=="booked"||e.booked_at).map(([t,i,c])=>{const u=p.indexOf(t),A=e.status==="cancelled"?"":u<$?"done":u===$?"now":"",y=n(t);return`<li class="${A}" data-st="${t}"><i>${c}</i><div><b>${i}</b>${t==="repairing"&&e.status==="waiting"?`<small class="w">${a(B[e.waiting_for]||"بانتظار")}</small>`:""}${y?`<small>${a(r(y))}</small>`:t==="booked"&&e.booked_at?`<small>${a(r(e.booked_at))}</small>`:""}</div></li>`}).join(""),m=String(s.phone||"").replace(/\D/g,"").replace(/^05/,"9665"),v='<img class="sar" src="riyal.png" alt="ر.س">';document.title=`${e.label} · ${s.shop_name_ar||"Board Phone"}`;const o=(t,i,c)=>i?`<div class="kv"><span>${t}</span><b${c?' dir="ltr"':""}>${a(i)}</b></div>`:"",b=n("received")||e.received_at,g=String(e.terms??P.terms).replace(/\{warranty_days\}/g,String(e.warranty_days??30)).split(`
`).map(t=>t.trim()).filter(Boolean),f=e.receipt?`
<section class="card rcpt">
  <div class="ttl"><b>سند استلام الجهاز</b><span dir="ltr">${a(e.label)}</span></div>
  ${o("الجهاز",e.device)}${o("تاريخ الاستلام",b?r(b):"")}${o("العطل",e.issue)}${o("IMEI",e.serial,!0)}
  ${o("المرفقات",e.accessories)}${o("حالة الجهاز عند الاستلام",e.device_condition)}${o("الفني",e.tech_name)}
  ${e.estimate?`<div class="tot"><span>السعر التقريبي</span><b>${w(e.estimate)} ${v}</b></div>`:""}
</section>
${g.length?`<section class="card pol"><b>شروط الصيانة</b><p>${g.map(t=>`• ${a(t)}`).join("<br>")}</p></section>`:""}`:"",h=["booked","received"].includes(e.status);d.innerHTML=`
<header class="hd"><img src="icon-color.png" alt=""><b>${a(s.shop_name_ar||"Board Phone")}</b><small>${e.receipt?"سند الاستلام ومتابعة الصيانة":"متابعة طلب الصيانة"}</small></header>
${h?f:""}<section class="card">
  <div class="ttl"><b>${e.receipt?"حالة الطلب":a(e.device)}</b><span dir="ltr">${a(e.label)}</span></div>
  ${e.status==="cancelled"?'<div class="void">تم إلغاء الطلب</div>':`<ol class="trk">${k}</ol>`}
  ${e.total?`<div class="tot"><span>المبلغ</span><b>${w(e.total)} ${v}</b></div>`:""}
  ${e.status==="ready"?'<p class="note ok">جهازك جاهز 🎉 تفضل بزيارتنا لاستلامه.</p>':""}
  ${e.status==="delivered"&&e.warranty_days>0?`<p class="note">الضمان ${e.warranty_days} يوماً من تاريخ التسليم.</p>`:""}
</section>
${h?"":f}
<footer class="ft">
  ${m?`<div class="row"><a class="btn wa" href="https://wa.me/${a(m)}" rel="noopener">💬 تواصل معنا</a></div>`:""}
  ${s.address?`<p>${a(s.address)}</p>`:""}
  <p class="pv">هذا الرابط خاص بك ولا يظهر في محركات البحث. لا نعرض اسمك أو رقمك هنا.</p>
</footer>`}(async()=>{const s=decodeURIComponent(location.hash.replace(/^#\/?/,""));if(!/^[A-Za-z0-9_-]{16,32}$/.test(s)){l("الرابط غير صحيح. تأكد أنك فتحت الرابط كاملاً من رسالة المحل.");return}d.innerHTML='<div class="loading">…</div>';try{const e=await I(s);!e||!e.repair?l():L(e)}catch{l(navigator.onLine===!1?"لا يوجد اتصال بالإنترنت. حاول مرة أخرى.":"تعذّر فتح الصفحة الآن. حاول بعد قليل.")}})();
