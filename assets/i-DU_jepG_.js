import"./modulepreload-polyfill-B5Qt9EMX.js";import{Q as y,p as w}from"./receipt-C2Mc6HAu.js";import{a as S,S as f}from"./client-config-DG3y5wNH.js";import{zatcaTlv as k,riyadhIso as A,invoiceA4Html as T}from"./invoice-BVX-hbgK.js";import{s as _,m as o,e as t}from"./core-ClWgKqDL.js";import{p as P,s as B,S as E,f as L,w as H}from"./invoice-send-ChlWcyCU.js";/* empty css                     */import"./preload-helper-Dp1pzeXC.js";import"./_commonjsHelpers-Cpj98o6Y.js";import"./brand-Cq0AY8WG.js";import"./barcode-9poui9tb.js";const I={font400:"fonts/Almarai-400.ttf",font800:"fonts/Almarai-800.ttf",logo:"icon-color.png",riyal:"riyal.png"},N={cash:"نقدي",card:"مدى / بطاقة",transfer:"تحويل بنكي"},d=document.getElementById("inv");async function R(e){const a=await fetch(`${S}/rest/v1/rpc/bp_invoice_public`,{method:"POST",headers:{apikey:f,Authorization:`Bearer ${f}`,"Content-Type":"application/json"},body:JSON.stringify({a:{token:e}}),referrerPolicy:"no-referrer"});if(!a.ok)throw new Error(`HTTP ${a.status}`);return a.json()}const j=e=>{const a=String(e||""),s=a.slice(0,10).split("-");return s.length===3?`${s[2]}/${s[1]}/${s[0]} · ${a.slice(11,16)}`:a};function p(e){d.innerHTML=`<div class="gone"><img src="icon-color.png" alt=""><i>🔒</i><b>الرابط غير متاح</b>
<p>${e||"انتهت صلاحية هذا الرابط أو تم إيقافه. للحصول على نسخة من فاتورتك تواصل مع المحل."}</p>
<p class="en" dir="ltr">This invoice link has expired or was stopped. Please contact the shop for a copy.</p></div>`}async function C(e){const{shop:a={},sale:s={},send:l={},template:r={}}=e,h=s.items||[],u=P(B(a)),m=Number(s.vat_rate??15),v=_(l.maps_url),b=_(l.review_url),$=String(a.phone||"").replace(/\D/g,"").replace(/^05/,"9665");let c="";if(a.vat_number){const n=k({seller:a.shop_name_ar,vatNo:a.vat_number,time:A(s.sold_at),total:o(s.total).replace(/,/g,""),vat:o(s.vat).replace(/,/g,"")});c=await y.toDataURL(n,{margin:0,width:220,errorCorrectionLevel:"M"})}const g='<img class="sar" src="riyal.png" alt="ر.س">',i=n=>H(n,g);document.getElementById("sar-css")||document.head.insertAdjacentHTML("beforeend",`<style id="sar-css">${E}</style>`),document.title=`فاتورة ${s.invoice_label||""} · ${a.shop_name_ar||"Board Phone"}`,d.innerHTML=`
<header class="hd"><img src="icon-color.png" alt=""><b>${t(a.shop_name_ar)}</b>${a.vat_number?`<small>الرقم الضريبي ${t(a.vat_number)}</small>`:""}</header>
<section class="card">
  <div class="ttl"><b>فاتورة ضريبية مبسطة</b><span dir="ltr">${t(s.invoice_label)}</span></div>
  ${s.status==="void"?'<div class="void">ملغاة · VOID</div>':""}
  <div class="kv"><span>التاريخ</span><b>${t(j(s.sold_at))}</b></div>
  ${s.customer_name?`<div class="kv"><span>العميل</span><b>${t(s.customer_name)}</b></div>`:""}
  <div class="kv"><span>طريقة الدفع</span><b>${t(N[s.payment_method]||s.payment_method||"")}</b></div>
  ${h.map(n=>`<div class="it"><span>${t(L(n.name,n.brand,n.brand_en,u,"wa"))} <small><bdi>× ${t(n.qty)}</bdi></small></span><b>${i(o(n.line_total))}</b></div>`).join("")}
  ${s.discount?`<div class="kv"><span>الخصم</span><b>${i(`−${o(s.discount)}`)}</b></div>`:""}
  <div class="kv"><span>المجموع قبل الضريبة</span><b>${i(o(s.total-s.vat))}</b></div>
  <div class="kv"><span>ضريبة القيمة المضافة ${t(m)}%</span><b>${i(o(s.vat))}</b></div>
  <div class="tot"><span>الإجمالي</span><b>${i(o(s.total))}</b></div>
  ${s.returned_total>0?`<div class="kv ret"><span>مرتجع من هذه الفاتورة</span><b>${i(`−${o(s.returned_total)}`)}</b></div>`:""}
</section>
${c?`<section class="card qrb"><img src="${c}" alt="ZATCA QR"><p>رمز الاستجابة السريعة (هيئة الزكاة والضريبة والجمارك). نفس الرمز المطبوع على الإيصال.</p></section>`:""}
<div class="bt"><button class="btn p" id="pdf">⬇ تحميل الفاتورة PDF</button></div>
${r.policy_ar||r.policy_en?`<section class="card pol"><b>الضمان والاسترجاع</b><p>${[r.policy_ar,r.policy_en].filter(Boolean).map(t).join("<br>")}</p></section>`:""}
<footer class="ft">
  <div class="row">${v?`<a class="btn map" href="${t(v)}" target="_blank" rel="noopener noreferrer">📍 موقعنا على الخريطة</a>`:""}
  ${/^9665\d{8}$/.test($)?`<a class="btn wa" href="https://wa.me/${$}" target="_blank" rel="noopener noreferrer">💬 تواصل معنا</a>`:""}</div>
  ${b?`<div class="stars">★★★★★</div><a class="btn rev" href="${t(b)}" target="_blank" rel="noopener noreferrer">⭐ قيّم تجربتك على قوقل</a>`:""}
  <p>${t(r.footer_ar||"شكراً لتسوقكم")} · ${t(a.shop_name_ar)}${a.address?`<br>${t(a.address)}`:""}${a.phone?`<br>جوال / واتساب <span dir="ltr">${t(a.phone)}</span>`:""}</p>
  <p class="pv">هذا الرابط خاص بك ولا يظهر في محركات البحث.${e.expires_on?` صالح حتى ${t(e.expires_on.split("-").reverse().join("/"))}.`:""}</p>
</footer>`,document.getElementById("pdf").onclick=async()=>{const n=await T({...s,customer_phone:null},{...a,vat_rate:m},{assets:I,template:r,send:l,link:location.href});w(n)}}(async()=>{const e=decodeURIComponent(location.hash.replace(/^#\/?/,""));if(!/^[A-Za-z0-9_-]{22}$/.test(e)){p("الرابط غير صحيح. تأكد أنك فتحت الرابط كاملاً من رسالة المحل.");return}d.innerHTML='<div class="loading">…</div>';try{const a=await R(e);!a||!a.sale?p():await C(a)}catch{p(navigator.onLine===!1?"لا يوجد اتصال بالإنترنت. حاول مرة أخرى.":"تعذّر فتح الفاتورة الآن. حاول بعد قليل.")}})();
