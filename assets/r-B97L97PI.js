import"./modulepreload-polyfill-B5Qt9EMX.js";import{a as E,S as w}from"./client-config-DG3y5wNH.js";import{e as a,m as l}from"./core-Cg5eJ9Jy.js";import{D as P}from"./repairs-BGPPfhSy.js";/* empty css                     */import"./invoice-send-D6dbwNPA.js";import"./brand-B-S87x3C.js";const S=[["booked","تم الحجز","📅"],["received","استلمنا الجهاز","📥"],["repairing","قيد الإصلاح","🔧"],["ready","جاهز للاستلام","✅"],["delivered","تم التسليم","📦"]],B={approval:"بانتظار موافقتك على التكلفة",part:"بانتظار وصول قطعة الغيار"},$=document.getElementById("inv");async function I(e){const t=await fetch(`${E}/rest/v1/rpc/bp_repair_track`,{method:"POST",headers:{apikey:w,Authorization:`Bearer ${w}`,"Content-Type":"application/json"},body:JSON.stringify({a:{token:e}}),referrerPolicy:"no-referrer"});if(!t.ok)throw new Error(`HTTP ${t.status}`);return t.json()}const d=e=>{const t=String(e||"").replace("T"," "),o=t.slice(0,10).split("-");return o.length===3?`${o[2]}/${o[1]}/${o[0]}${t.length>10?` · ${t.slice(11,16)}`:""}`:t};function p(e){$.innerHTML=`<div class="gone"><img src="icon-color.png" alt=""><i>🔒</i><b>الرابط غير متاح</b>
<p>${e||"هذا الرابط غير صحيح أو أوقفه المحل. تواصل مع المحل لمعرفة حالة جهازك."}</p>
<p class="en" dir="ltr">This tracking link is not available. Please contact the shop.</p></div>`}function L({shop:e={},repair:t}){const o=s=>(t.history||[]).filter(i=>i.status===s).map(i=>i.at).pop(),m=S.map(s=>s[0]),T=t.status==="waiting"?"repairing":t.status,v=m.indexOf(T),k=S.filter(([s])=>s!=="booked"||t.booked_at).map(([s,i,r])=>{const y=m.indexOf(s),A=t.status==="cancelled"?"":y<v?"done":y===v?"now":"",_=o(s);return`<li class="${A}" data-st="${s}"><i>${r}</i><div><b>${i}</b>${s==="repairing"&&t.status==="waiting"?`<small class="w">${a(B[t.waiting_for]||"بانتظار")}</small>`:""}${_?`<small>${a(d(_))}</small>`:s==="booked"&&t.booked_at?`<small>${a(d(t.booked_at))}</small>`:""}</div></li>`}).join(""),b=String(e.phone||"").replace(/\D/g,"").replace(/^05/,"9665"),c='<img class="sar" src="riyal.png" alt="ر.س">';document.title=`${t.label} · ${e.shop_name_ar||"Board Phone"}`;const n=(s,i,r)=>i?`<div class="kv"><span>${s}</span><b${r?' dir="ltr"':""}>${a(i)}</b></div>`:"",g=o("received")||t.received_at,f=String(t.terms??P.terms).replace(/\{warranty_days\}/g,String(t.warranty_days??30)).split(`
`).map(s=>s.trim()).filter(Boolean),h=t.receipt?`
<section class="card rcpt">
  <div class="ttl"><b>سند استلام الجهاز</b><span dir="ltr">${a(t.label)}</span></div>
  ${n("الجهاز",t.device)}${n("تاريخ الاستلام",g?d(g):"")}${n("العطل",t.issue)}${n("IMEI",t.serial,!0)}
  ${n("المرفقات",t.accessories)}${n("حالة الجهاز عند الاستلام",t.device_condition)}${n("الفني",t.tech_name)}
  ${t.estimate?`<div class="tot"><span>السعر التقريبي</span><b>${l(t.estimate)} ${c}</b></div>`:""}
</section>
${f.length?`<section class="card pol"><b>شروط الصيانة</b><p>${f.map(s=>`• ${a(s)}`).join("<br>")}</p></section>`:""}`:"",u=["booked","received"].includes(t.status);$.innerHTML=`
<header class="hd"><img src="icon-color.png" alt=""><b>${a(e.shop_name_ar||"Board Phone")}</b><small>${t.receipt?"سند الاستلام ومتابعة الصيانة":"متابعة طلب الصيانة"}</small></header>
${u?h:""}<section class="card">
  <div class="ttl"><b>${t.receipt?"حالة الطلب":a(t.device)}</b><span dir="ltr">${a(t.label)}</span></div>
  ${t.status==="cancelled"?'<div class="void">تم إلغاء الطلب</div>':`<ol class="trk">${k}</ol>`}
  ${t.total?`<div class="tot"><span>المبلغ</span><b>${l(t.total)} ${c}</b></div>`:""}
  ${t.deposit?`<div class="tot"><span>العربون المدفوع</span><b>${l(t.deposit)} ${c}</b></div>`:""}
  ${t.deposit&&t.total>t.deposit?`<div class="tot"><span>المتبقي</span><b>${l(t.total-t.deposit)} ${c}</b></div>`:""}
  ${t.status==="ready"?'<p class="note ok">جهازك جاهز 🎉 تفضل بزيارتنا لاستلامه.</p>':""}
  ${t.status==="delivered"&&t.warranty_days>0?`<p class="note">الضمان ${t.warranty_days} يوماً من تاريخ التسليم.</p>`:""}
</section>
${u?"":h}
<footer class="ft">
  ${b?`<div class="row"><a class="btn wa" href="https://wa.me/${a(b)}" rel="noopener">💬 تواصل معنا</a></div>`:""}
  ${e.address?`<p>${a(e.address)}</p>`:""}
  <p class="pv">هذا الرابط خاص بك ولا يظهر في محركات البحث. لا نعرض اسمك أو رقمك هنا.</p>
</footer>`}(async()=>{const e=decodeURIComponent(location.hash.replace(/^#\/?/,""));if(!/^[A-Za-z0-9_-]{16,32}$/.test(e)){p("الرابط غير صحيح. تأكد أنك فتحت الرابط كاملاً من رسالة المحل.");return}$.innerHTML='<div class="loading">…</div>';try{const t=await I(e);!t||!t.repair?p():L(t)}catch{p(navigator.onLine===!1?"لا يوجد اتصال بالإنترنت. حاول مرة أخرى.":"تعذّر فتح الصفحة الآن. حاول بعد قليل.")}})();
