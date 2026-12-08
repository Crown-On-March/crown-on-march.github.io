const a=t=>String(t??"").replace(/[&<>"]/g,r=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"})[r]),u=t=>(Number(t||0)/100).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}),v=t=>/^https:\/\/[^\s"<>]+$/i.test(String(t||"").trim())?String(t).trim():"",s={pri:"#2F55D4",ind:"#1C1A4F"};function m(t={}){const r=(i,o)=>i?`@font-face{font-family:Alm;src:url(${i});font-weight:${o}}`:"";return`${r(t.font400,"400 700")}${r(t.font800,800)}
@page{size:A4;margin:0}
:root{--p:${s.pri};--ind:${s.ind};--ink:#1B1D2E;--mut:#6B7083;--line:#DDE1EC;--soft:#F3F5FB;--ok:#1E9E5A;--red:#C9372C}
*{box-sizing:border-box;margin:0;padding:0}
html{color-scheme:light;background:#fff}
body{font-family:Alm,Almarai,Tahoma,Arial,sans-serif;color:var(--ink);font-size:10.5px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.a4{width:210mm;min-height:297mm;padding:10mm 11mm 0;display:flex;flex-direction:column;page-break-after:always;position:relative}
.a4:last-child{page-break-after:auto}
.sar{height:.78em;vertical-align:-.05em;margin-inline-start:2px}
.en{direction:ltr;unicode-bidi:embed;color:var(--mut);font-size:.85em}
.ltr{direction:ltr;unicode-bidi:embed}
.pnb-l{color:#555;font-weight:400}
.hd{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding-bottom:12px;border-bottom:3px solid var(--ind);position:relative}
.hd:after{content:'';position:absolute;bottom:-3px;inset-inline-end:0;width:120px;height:3px;background:var(--p)}
.shop{display:flex;gap:12px;align-items:center}
.shop img{width:58px;max-height:58px;object-fit:contain}
.shop b{font-size:17px;display:block;font-weight:800}
.shop .ens{direction:ltr;text-align:start;font-size:10.5px;color:var(--p);font-weight:800;letter-spacing:.5px}
.shop p{color:var(--mut);font-size:9.3px;line-height:1.6;margin-top:2px}
.ttl{text-align:end}
.ttl h1{font-size:18px;color:var(--ind);font-weight:800}.ttl .en{display:block;font-size:10.5px;margin-top:2px}
.ttl .no{display:inline-block;margin-top:7px;background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:4px 10px;font-size:12px;font-weight:800;direction:ltr}
.meta{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;justify-content:flex-end}
.meta span{background:var(--soft);border:1px solid var(--line);border-radius:5px;padding:2px 8px;font-size:9.3px}
.void{color:var(--red);border:2px solid var(--red);border-radius:6px;padding:3px 10px;font-weight:800;font-size:13px;display:inline-block;margin-top:6px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}
.box{border:1px solid var(--line);border-radius:8px;overflow:hidden}
.box h4{background:var(--soft);padding:6px 10px;font-size:10.5px;display:flex;justify-content:space-between;border-bottom:1px solid var(--line)}
.kv{display:flex;justify-content:space-between;gap:10px;padding:4px 10px;line-height:1.5}
.kv span{color:var(--mut)}
table{width:100%;border-collapse:collapse;margin-top:12px}
thead{display:table-header-group}
tr{page-break-inside:avoid}
th{background:var(--ind);color:#fff;font-weight:700;padding:6px;font-size:9.3px;line-height:1.35;text-align:start}
th .en{color:#B9BDE8;display:block;font-size:8px}
td{padding:5px 6px;border-bottom:1px solid var(--line);vertical-align:top;text-align:start}
tbody tr:nth-child(even) td{background:#FAFBFE}
td.n,th.n{text-align:end;direction:ltr}
td small{color:var(--mut);display:block;font-size:8.5px}
.tot{display:grid;grid-template-columns:1fr 280px;gap:14px;margin-top:12px;align-items:start;page-break-inside:avoid}
.tot .t .kv{border-bottom:1px solid var(--line);padding:5px 10px}
.grand{background:var(--ind);color:#fff;border-radius:8px;display:flex;justify-content:space-between;align-items:center;padding:9px 12px;margin:6px}
.grand b{font-size:16px;font-weight:800}.grand .sar{filter:invert(1)}.grand .en{color:#B9BDE8;display:block}
.words{background:var(--soft);border-radius:8px;padding:8px 10px;line-height:1.7}
.pay{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
.pay span{border:1px solid var(--line);border-radius:20px;padding:3px 10px}
.terms{margin-top:12px;border:1px dashed var(--line);border-radius:8px;padding:8px 10px;color:#3A3E55;line-height:1.7;font-size:9.3px;page-break-inside:avoid}
.sign{display:grid;grid-template-columns:1fr 1fr;gap:40px;margin-top:20px;page-break-inside:avoid}
.sign div{border-top:1px solid #999;padding-top:4px;text-align:center;color:var(--mut)}
.zq{display:flex;gap:10px;align-items:center;margin-top:12px}
.zq img{width:84px;height:84px}
.zq p{color:var(--mut);font-size:9px;line-height:1.6}
.ft{margin-top:auto;margin-inline:-11mm;background:var(--ind);color:#fff;padding:10px 11mm;display:grid;grid-template-columns:auto 1fr auto;gap:16px;align-items:center}
.ft .q img{width:62px;height:62px;background:#fff;border-radius:6px;padding:4px;display:block}
.ft .cap{font-size:8.5px;color:#B9BDE8;text-align:center;margin-top:3px}
.ft .mid{line-height:1.8;font-size:9.3px;color:#D5D7F2}.ft .mid b{color:#fff;font-size:11px}
.ft .side{text-align:end;font-size:8.8px;color:#B9BDE8;line-height:1.7;direction:ltr}
.spacer{height:12px}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:12px}
.kpi{border:1px solid var(--line);border-radius:8px;padding:8px 10px;position:relative;overflow:hidden}
.kpi:before{content:'';position:absolute;top:0;inset-inline-start:0;width:4px;height:100%;background:var(--p)}
.kpi span{color:var(--mut);font-size:9.3px}.kpi b{display:block;font-size:15px;margin-top:3px;font-weight:800}
.kpi small{font-size:8.5px;color:var(--mut)}.kpi small.up{color:var(--ok)}.kpi small.dn{color:var(--red)}
.sec{font-size:12px;font-weight:800;color:var(--ind);margin-top:14px;display:flex;align-items:center;gap:6px;page-break-after:avoid}
.sec:before{content:'';width:4px;height:13px;background:var(--p);border-radius:2px}
.sec .en{font-size:9px;font-weight:400}
table.r{margin-top:6px}
table.r th{background:var(--soft);color:var(--ink);border-bottom:2px solid var(--ind)}
table.r th .en{color:var(--mut)}
table.r tr.sum td{background:#EEF2FF;font-weight:800;border-bottom:0}
.two{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.bar{height:7px;border-radius:4px;background:var(--p);display:inline-block;vertical-align:middle}
.empty{color:var(--mut);padding:10px;text-align:center;border:1px dashed var(--line);border-radius:8px;margin-top:6px}
.up{color:var(--ok)}.dn{color:var(--red)}
.rft{margin-top:auto;margin-inline:-11mm;border-top:1px solid var(--line);padding:8px 11mm;display:flex;justify-content:space-between;gap:12px;color:var(--mut);font-size:8.5px}
.rft b{color:var(--ind)}
@media screen{body{background:#DADDE8}.a4{background:#fff;margin:12px auto;box-shadow:0 6px 30px rgba(28,26,79,.2)}}`}function b(t,r={}){const i=[t.address&&a(t.address),t.phone&&`<bdi dir="ltr">${a(t.phone)}</bdi>`].filter(Boolean).join(" · "),o=[t.vat_number&&`الرقم الضريبي ${a(t.vat_number)}`,t.cr_number&&`السجل التجاري ${a(t.cr_number)}`].filter(Boolean).join(" · ");return`<div class="shop">${r.logo?`<img src="${r.logo}" alt="">`:""}<div><b>${a(t.shop_name_ar||"بورد فون للاتصالات")}</b>${t.shop_name_en?`<div class="ens">${a(String(t.shop_name_en).toUpperCase())}</div>`:""}
<p>${i}${o?`<br>${o}`:""}</p></div></div>`}function k(t,r,{title:i,en:o,right:e=""}){return`<div class="hd">${b(t,r)}<div class="ttl"><h1>${a(i)}</h1>${o?`<span class="en">${a(o)}</span>`:""}${e}</div></div>`}function y(t,{lang:r="ar",title:i="",assets:o={},zebra:e=""}={}){const n=r!=="en";return`<!doctype html><html lang="${n?"ar":"en"}" dir="${n?"rtl":"ltr"}"><head><meta charset="utf-8"><title>${a(i)}</title><style>${m(o)}</style>${e}</head><body>${t}</body></html>`}const $=t=>t&&t.riyal?`<img class="sar" src="${t.riyal}" alt="SAR">`:" ر.س",g=["","واحد","اثنان","ثلاثة","أربعة","خمسة","ستة","سبعة","ثمانية","تسعة","عشرة","أحد عشر","اثنا عشر","ثلاثة عشر","أربعة عشر","خمسة عشر","ستة عشر","سبعة عشر","ثمانية عشر","تسعة عشر"],c=["","","عشرون","ثلاثون","أربعون","خمسون","ستون","سبعون","ثمانون","تسعون"],h=["","مائة","مائتان","ثلاثمائة","أربعمائة","خمسمائة","ستمائة","سبعمائة","ثمانمائة","تسعمائة"];function d(t){const r=Math.floor(t/100),i=t%100,o=[];if(r&&o.push(h[r]),i)if(i<20)o.push(g[i]);else{const e=i%10;o.push(e?`${g[e]} و${c[Math.floor(i/10)]}`:c[Math.floor(i/10)])}return o.join(" و")}function x(t,r,i,o,e){return t===1?r:t===2?i:t>=3&&t<=10?`${d(t)} ${o}`:`${d(t)} ${e}`}function f(t){if(t=Math.floor(Math.abs(Number(t)||0)),t===0)return"صفر";const r=Math.floor(t/1e6),i=Math.floor(t%1e6/1e3),o=t%1e3,e=[];return r&&e.push(x(r,"مليون","مليونان","ملايين","مليون")),i&&e.push(x(i,"ألف","ألفان","آلاف","ألف")),o&&e.push(d(o)),e.join(" و")}function w(t){const r=Math.round(Math.abs(Number(t)||0)),i=Math.floor(r/100),o=r%100,e=l=>{const p=l%100;return p>=3&&p<=10?"ريالات سعودية":p===0&&l>0?"ريال سعودي":"ريالاً سعودياً"};let n=`${f(i)} ${e(i)}`;return o&&(n+=` و${f(o)} هللة`),`${n} فقط لا غير`}export{w as a,a as e,k as h,u as m,y as p,$ as r,v as s};
