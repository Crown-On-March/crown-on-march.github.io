import"./modulepreload-polyfill-B5Qt9EMX.js";import{Q as u,p as g}from"./receipt-BRee6eLQ.js";import{a as y,S as $}from"./client-config-DG3y5wNH.js";import{zatcaTlv as k,riyadhIso as w,invoiceA4Html as A}from"./invoice-2ETQeUj4.js";import{s as _,m as n,e as s}from"./core-RA_73t5P.js";/* empty css                     */import"./preload-helper-Dp1pzeXC.js";import"./_commonjsHelpers-Cpj98o6Y.js";import"./invoice-send-D5eM_zWc.js";const S={font400:"fonts/Almarai-400.ttf",font800:"fonts/Almarai-800.ttf",logo:"icon-color.png",riyal:"riyal.png"},T={cash:"نقدي",card:"مدى / بطاقة",transfer:"تحويل بنكي"},p=document.getElementById("inv");async function P(e){const a=await fetch(`${y}/rest/v1/rpc/bp_invoice_public`,{method:"POST",headers:{apikey:$,Authorization:`Bearer ${$}`,"Content-Type":"application/json"},body:JSON.stringify({a:{token:e}}),referrerPolicy:"no-referrer"});if(!a.ok)throw new Error(`HTTP ${a.status}`);return a.json()}const B=e=>{const a=String(e||""),t=a.slice(0,10).split("-");return t.length===3?`${t[2]}/${t[1]}/${t[0]} · ${a.slice(11,16)}`:a};function c(e){p.innerHTML=`<div class="gone"><img src="icon-color.png" alt=""><i>🔒</i><b>الرابط غير متاح</b>
<p>${e||"انتهت صلاحية هذا الرابط أو تم إيقافه. للحصول على نسخة من فاتورتك تواصل مع المحل."}</p>
<p class="en" dir="ltr">This invoice link has expired or was stopped. Please contact the shop for a copy.</p></div>`}async function E(e){const{shop:a={},sale:t={},send:i={},template:r={}}=e,f=t.items||[],d=Number(t.vat_rate??15),v=_(i.maps_url),m=_(i.review_url),b=String(a.phone||"").replace(/\D/g,"").replace(/^05/,"9665");let l="";if(a.vat_number){const o=k({seller:a.shop_name_ar,vatNo:a.vat_number,time:w(t.sold_at),total:n(t.total).replace(/,/g,""),vat:n(t.vat).replace(/,/g,"")});l=await u.toDataURL(o,{margin:0,width:220,errorCorrectionLevel:"M"})}const h='<img class="sar" src="riyal.png" alt="ر.س">';document.title=`فاتورة ${t.invoice_label||""} · ${a.shop_name_ar||"Board Phone"}`,p.innerHTML=`
<header class="hd"><img src="icon-color.png" alt=""><b>${s(a.shop_name_ar)}</b>${a.vat_number?`<small>الرقم الضريبي ${s(a.vat_number)}</small>`:""}</header>
<section class="card">
  <div class="ttl"><b>فاتورة ضريبية مبسطة</b><span dir="ltr">${s(t.invoice_label)}</span></div>
  ${t.status==="void"?'<div class="void">ملغاة · VOID</div>':""}
  <div class="kv"><span>التاريخ</span><b>${s(B(t.sold_at))}</b></div>
  ${t.customer_name?`<div class="kv"><span>العميل</span><b>${s(t.customer_name)}</b></div>`:""}
  <div class="kv"><span>طريقة الدفع</span><b>${s(T[t.payment_method]||t.payment_method||"")}</b></div>
  ${f.map(o=>`<div class="it"><span>${s(o.name)} <small><bdi>× ${s(o.qty)}</bdi></small></span><b>${n(o.line_total)}</b></div>`).join("")}
  ${t.discount?`<div class="kv"><span>الخصم</span><b>−${n(t.discount)}</b></div>`:""}
  <div class="kv"><span>المجموع قبل الضريبة</span><b>${n(t.total-t.vat)}</b></div>
  <div class="kv"><span>ضريبة القيمة المضافة ${s(d)}%</span><b>${n(t.vat)}</b></div>
  <div class="tot"><span>الإجمالي</span><b>${n(t.total)} ${h}</b></div>
  ${t.returned_total>0?`<div class="kv ret"><span>مرتجع من هذه الفاتورة</span><b>−${n(t.returned_total)}</b></div>`:""}
</section>
${l?`<section class="card qrb"><img src="${l}" alt="ZATCA QR"><p>رمز الاستجابة السريعة (هيئة الزكاة والضريبة والجمارك). نفس الرمز المطبوع على الإيصال.</p></section>`:""}
<div class="bt"><button class="btn p" id="pdf">⬇ تحميل الفاتورة PDF</button></div>
${r.policy_ar||r.policy_en?`<section class="card pol"><b>الضمان والاسترجاع</b><p>${[r.policy_ar,r.policy_en].filter(Boolean).map(s).join("<br>")}</p></section>`:""}
<footer class="ft">
  <div class="row">${v?`<a class="btn map" href="${s(v)}" target="_blank" rel="noopener noreferrer">📍 موقعنا على الخريطة</a>`:""}
  ${/^9665\d{8}$/.test(b)?`<a class="btn wa" href="https://wa.me/${b}" target="_blank" rel="noopener noreferrer">💬 تواصل معنا</a>`:""}</div>
  ${m?`<div class="stars">★★★★★</div><a class="btn rev" href="${s(m)}" target="_blank" rel="noopener noreferrer">⭐ قيّم تجربتك على قوقل</a>`:""}
  <p>${s(r.footer_ar||"شكراً لتسوقكم")} · ${s(a.shop_name_ar)}${a.address?`<br>${s(a.address)}`:""}${a.phone?`<br>جوال / واتساب <span dir="ltr">${s(a.phone)}</span>`:""}</p>
  <p class="pv">هذا الرابط خاص بك ولا يظهر في محركات البحث.${e.expires_on?` صالح حتى ${s(e.expires_on.split("-").reverse().join("/"))}.`:""}</p>
</footer>`,document.getElementById("pdf").onclick=async()=>{const o=await A({...t,customer_phone:null},{...a,vat_rate:d},{assets:S,template:r,send:i,link:location.href});g(o)}}(async()=>{const e=decodeURIComponent(location.hash.replace(/^#\/?/,""));if(!/^[A-Za-z0-9_-]{22}$/.test(e)){c("الرابط غير صحيح. تأكد أنك فتحت الرابط كاملاً من رسالة المحل.");return}p.innerHTML='<div class="loading">…</div>';try{const a=await P(e);!a||!a.sale?c():await E(a)}catch{c(navigator.onLine===!1?"لا يوجد اتصال بالإنترنت. حاول مرة أخرى.":"تعذّر فتح الفاتورة الآن. حاول بعد قليل.")}})();
