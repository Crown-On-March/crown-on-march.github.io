import"./modulepreload-polyfill-B5Qt9EMX.js";import{Q as g,p as y}from"./receipt-BPlrY9mL.js";import{a as w,S as $}from"./client-config-DG3y5wNH.js";import{zatcaTlv as k,riyadhIso as A,invoiceA4Html as S}from"./invoice--3zy7Fm2.js";import{s as _,m as o,e as s}from"./core-Cg5eJ9Jy.js";import{p as T,s as P,f as B}from"./invoice-send-D6dbwNPA.js";/* empty css                     */import"./preload-helper-Dp1pzeXC.js";import"./_commonjsHelpers-Cpj98o6Y.js";import"./brand-B-S87x3C.js";const E={font400:"fonts/Almarai-400.ttf",font800:"fonts/Almarai-800.ttf",logo:"icon-color.png",riyal:"riyal.png"},L={cash:"نقدي",card:"مدى / بطاقة",transfer:"تحويل بنكي"},p=document.getElementById("inv");async function R(e){const a=await fetch(`${w}/rest/v1/rpc/bp_invoice_public`,{method:"POST",headers:{apikey:$,Authorization:`Bearer ${$}`,"Content-Type":"application/json"},body:JSON.stringify({a:{token:e}}),referrerPolicy:"no-referrer"});if(!a.ok)throw new Error(`HTTP ${a.status}`);return a.json()}const H=e=>{const a=String(e||""),t=a.slice(0,10).split("-");return t.length===3?`${t[2]}/${t[1]}/${t[0]} · ${a.slice(11,16)}`:a};function c(e){p.innerHTML=`<div class="gone"><img src="icon-color.png" alt=""><i>🔒</i><b>الرابط غير متاح</b>
<p>${e||"انتهت صلاحية هذا الرابط أو تم إيقافه. للحصول على نسخة من فاتورتك تواصل مع المحل."}</p>
<p class="en" dir="ltr">This invoice link has expired or was stopped. Please contact the shop for a copy.</p></div>`}async function N(e){const{shop:a={},sale:t={},send:i={},template:r={}}=e,f=t.items||[],h=T(P(a)),d=Number(t.vat_rate??15),m=_(i.maps_url),v=_(i.review_url),b=String(a.phone||"").replace(/\D/g,"").replace(/^05/,"9665");let l="";if(a.vat_number){const n=k({seller:a.shop_name_ar,vatNo:a.vat_number,time:A(t.sold_at),total:o(t.total).replace(/,/g,""),vat:o(t.vat).replace(/,/g,"")});l=await g.toDataURL(n,{margin:0,width:220,errorCorrectionLevel:"M"})}const u='<img class="sar" src="riyal.png" alt="ر.س">';document.title=`فاتورة ${t.invoice_label||""} · ${a.shop_name_ar||"Board Phone"}`,p.innerHTML=`
<header class="hd"><img src="icon-color.png" alt=""><b>${s(a.shop_name_ar)}</b>${a.vat_number?`<small>الرقم الضريبي ${s(a.vat_number)}</small>`:""}</header>
<section class="card">
  <div class="ttl"><b>فاتورة ضريبية مبسطة</b><span dir="ltr">${s(t.invoice_label)}</span></div>
  ${t.status==="void"?'<div class="void">ملغاة · VOID</div>':""}
  <div class="kv"><span>التاريخ</span><b>${s(H(t.sold_at))}</b></div>
  ${t.customer_name?`<div class="kv"><span>العميل</span><b>${s(t.customer_name)}</b></div>`:""}
  <div class="kv"><span>طريقة الدفع</span><b>${s(L[t.payment_method]||t.payment_method||"")}</b></div>
  ${f.map(n=>`<div class="it"><span>${s(B(n.name,n.brand,n.brand_en,h,"wa"))} <small><bdi>× ${s(n.qty)}</bdi></small></span><b>${o(n.line_total)}</b></div>`).join("")}
  ${t.discount?`<div class="kv"><span>الخصم</span><b>−${o(t.discount)}</b></div>`:""}
  <div class="kv"><span>المجموع قبل الضريبة</span><b>${o(t.total-t.vat)}</b></div>
  <div class="kv"><span>ضريبة القيمة المضافة ${s(d)}%</span><b>${o(t.vat)}</b></div>
  <div class="tot"><span>الإجمالي</span><b>${o(t.total)} ${u}</b></div>
  ${t.returned_total>0?`<div class="kv ret"><span>مرتجع من هذه الفاتورة</span><b>−${o(t.returned_total)}</b></div>`:""}
</section>
${l?`<section class="card qrb"><img src="${l}" alt="ZATCA QR"><p>رمز الاستجابة السريعة (هيئة الزكاة والضريبة والجمارك). نفس الرمز المطبوع على الإيصال.</p></section>`:""}
<div class="bt"><button class="btn p" id="pdf">⬇ تحميل الفاتورة PDF</button></div>
${r.policy_ar||r.policy_en?`<section class="card pol"><b>الضمان والاسترجاع</b><p>${[r.policy_ar,r.policy_en].filter(Boolean).map(s).join("<br>")}</p></section>`:""}
<footer class="ft">
  <div class="row">${m?`<a class="btn map" href="${s(m)}" target="_blank" rel="noopener noreferrer">📍 موقعنا على الخريطة</a>`:""}
  ${/^9665\d{8}$/.test(b)?`<a class="btn wa" href="https://wa.me/${b}" target="_blank" rel="noopener noreferrer">💬 تواصل معنا</a>`:""}</div>
  ${v?`<div class="stars">★★★★★</div><a class="btn rev" href="${s(v)}" target="_blank" rel="noopener noreferrer">⭐ قيّم تجربتك على قوقل</a>`:""}
  <p>${s(r.footer_ar||"شكراً لتسوقكم")} · ${s(a.shop_name_ar)}${a.address?`<br>${s(a.address)}`:""}${a.phone?`<br>جوال / واتساب <span dir="ltr">${s(a.phone)}</span>`:""}</p>
  <p class="pv">هذا الرابط خاص بك ولا يظهر في محركات البحث.${e.expires_on?` صالح حتى ${s(e.expires_on.split("-").reverse().join("/"))}.`:""}</p>
</footer>`,document.getElementById("pdf").onclick=async()=>{const n=await S({...t,customer_phone:null},{...a,vat_rate:d},{assets:E,template:r,send:i,link:location.href});y(n)}}(async()=>{const e=decodeURIComponent(location.hash.replace(/^#\/?/,""));if(!/^[A-Za-z0-9_-]{22}$/.test(e)){c("الرابط غير صحيح. تأكد أنك فتحت الرابط كاملاً من رسالة المحل.");return}p.innerHTML='<div class="loading">…</div>';try{const a=await R(e);!a||!a.sale?c():await N(a)}catch{c(navigator.onLine===!1?"لا يوجد اتصال بالإنترنت. حاول مرة أخرى.":"تعذّر فتح الفاتورة الآن. حاول بعد قليل.")}})();
