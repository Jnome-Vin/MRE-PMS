// รายงานสรุปรายรับประจำเดือน (ละเอียด) — ตามไฟล์ Excel "สรุปรายได้ประจำเดือน" ของเจ้าของ + mockup ที่อนุมัติ 29 ธ.ค. 2569
// ค่าเช่า/น้ำ/ไฟ/การรับเงิน มาจากบิล · ยอดจ่ายการไฟฟ้า/ประปา ส่วนกลาง และหนี้สูญ กรอกเองรายเดือน (เก็บที่ settings id "income-ปปปป-ดด")
// ผังมิเตอร์ (มิเตอร์ไหนจ่ายให้คลังไหน) อยู่ใน site.js → income · ไม่มีค่าใดถูกเดา: ช่องที่ยังไม่กรอกแสดง "ยังไม่กรอก" และเตือนว่ายอดสุทธิยังไม่ครบ
import * as db from './db.js';
import * as M from './model.js';
import * as acc from './access.js';
import * as api from './api.js';
import { SITE, isServerMode } from './config.js';
import { esc, periodLabel, shiftPeriod, thDate, openModal, closeModal, toast, downloadCsv } from './ui.js';
import { printInFrame } from './printframe.js';

const CFG = SITE.income || null;
export const available = () => !!CFG;
export const canEdit = () => ['admin', 'manager'].includes(acc.current().role);
const WHT = 0.05;                                   // ค่าเช่า นิติบุคคลหัก ณ ที่จ่าย 5% (ใช้ประมาณเฉพาะบิลที่ยังจ่ายไม่ครบ · จ่ายแล้วใช้ยอดที่บันทึกจริง)
const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const S = a => r2(a.reduce((x, y) => x + (Number(y) || 0), 0));
const has = v => v !== '' && v != null && !isNaN(v);
const f = v => has(v) ? Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '';
const recId = p => 'income-' + p;
export const monthRec = p => db.get('settings', recId(p)) || { id: recId(p), elecPaid: {}, waterPaid: {}, common: {}, badDebt: '' };
const isFine = o => /^ค่าปรับ/.test(String(o.name || '').trim());

// ผู้เช่าเป็นนิติบุคคลหรือไม่: ดูจากสัญญา · ไม่มีข้อมูลสัญญา = ดูชื่อบริษัท/เลขผู้เสียภาษี
export function isCompany(t) {
  if (!t) return false;
  const k = t.contract?.tenantType;
  return k ? k !== 'person' : !!(t.company || String(t.taxId || '').trim());
}
const slipKey = p => p.slipRef || p.slipHash || p.slipId || (p.combined ? 'c:' + JSON.stringify(p.combined) : '');

// ---------- คำนวณ ----------
export function incomeFull(period) {
  const rec = monthRec(period), end = period + '-31', start = period + '-01';
  const common = CFG.common.map(([id, name]) => ({ id, name, ...(rec.common?.[id] || {}) }));
  const slips = {}, addSlip = (b, p) => { const k = slipKey(p); if (k) (slips[k] = slips[k] || []).push({ b, p }); return k; };
  const bills = db.all('bills').filter(b => b.status !== 'draft');
  bills.forEach(b => (b.payments || []).forEach(p => addSlip(b, p)));

  const lineOf = b => {
    const c = M.calcBill(b), pays = (b.payments || []), inMonth = pays.filter(p => String(p.date || '') <= end), later = pays.filter(p => String(p.date || '') > end);
    const fine = S(c.items.filter(isFine).map(o => o.amount));
    const other = r2((Number(b.fridge) || 0) + (Number(b.parking) || 0) + (Number(b.phone) || 0) + c.other - fine);
    const gross = r2(b.rent), real = S(pays.map(p => p.wht)), open = M.billState(b) !== 'paid';
    const est = open && !real && gross > 0 && isCompany(db.get('tenants', b.tenantId));
    const wht = est ? r2(gross * WHT) : real;
    const got = S(inMonth.map(p => p.amount)), rent = r2(gross - wht);
    const total = r2(rent + c.water + c.elec + other);
    return { b, c, gross, wht, est, rent, water: c.water, elec: c.elec, other, fine, total, got, pays: inMonth, later, left: Math.max(0, r2(total + fine - got)) };
  };
  const byRoom = {}, internal = [];
  bills.filter(b => b.period === period).forEach(b => M.billState(b) === 'internal' ? internal.push(b.room) : (byRoom[b.room] = byRoom[b.room] || []).push(lineOf(b)));

  // กลุ่มตามมิเตอร์การไฟฟ้า + กลุ่มสุดท้าย = คลังที่ไม่มีในผังมิเตอร์
  const com = Object.fromEntries(common.map(x => [x.id, x])), used = new Set();
  const groups = CFG.elec.map(([m, ids]) => ({ m, ids, paid: rec.elecPaid?.[m], rows: ids.flatMap(id => { used.add(id); return com[id] ? [{ com: com[id], id }] : (byRoom[id] || []).map(l => ({ l, id })); }) }));
  // คลังที่รวมอยู่ในบิลของคลังอื่น (เช่าหลายหลังในสัญญาเดียว)
  const joinedIn = id => bills.find(b => b.period === period && b.room !== id && (b.rooms || []).includes(id))?.room;
  groups.forEach(g => { if (!g.rows.length) g.joined = g.ids.map(joinedIn).find(Boolean); });
  const rest = Object.keys(byRoom).filter(id => !used.has(id)).sort((a, b) => a.localeCompare(b, 'th', { numeric: true }));
  if (rest.length) groups.push({ m: '', rows: rest.flatMap(id => byRoom[id].map(l => ({ l, id }))) });
  const lines = Object.values(byRoom).flat(), cw = S(common.map(x => x.w)), ce = S(common.map(x => x.e));
  const t = { gross: S(lines.map(l => l.gross)), wht: S(lines.map(l => l.wht)), rent: S(lines.map(l => l.rent)), water: r2(S(lines.map(l => l.water)) + cw), elec: r2(S(lines.map(l => l.elec)) + ce),
    other: S(lines.map(l => l.other)), fine: S(lines.map(l => l.fine)), got: S(lines.map(l => l.got)), left: S(lines.map(l => l.left)) };
  t.total = r2(t.rent + t.water + t.elec + t.other);
  t.elecPaid = S(CFG.elec.map(([m]) => rec.elecPaid?.[m]));

  // ยกมา: เงินที่รับในเดือนนี้ของบิลเดือนก่อน ๆ — ไม่นับเป็นรายได้เดือนนี้
  const carry = bills.filter(b => b.period < period).flatMap(b => (b.payments || []).filter(p => p.date >= start && p.date <= end).map(p => ({ b, p })))
    .sort((a, b) => a.p.date.localeCompare(b.p.date) || a.b.room.localeCompare(b.b.room));

  const waterOf = id => com[id] ? Number(com[id].w) || 0 : S(lines.map(l => { if (!(l.b.rooms?.length > 1) || !l.c.wParts) return l.b.room === id ? l.water : 0;
    return S(l.c.wParts.filter(p => (l.b.rooms.includes(p.name) ? p.name : l.b.room) === id).map(p => p.amount)); }));   // บิลรวมหลายคลัง: แยกค่าน้ำตามมิเตอร์ของแต่ละคลัง
  const water = CFG.water.map(([m, ids]) => { const paid = rec.waterPaid?.[m], got = S(ids.map(waterOf)); return { m, ids, paid, got, diff: has(paid) ? r2(got - paid) : null }; });
  const inWater = new Set(CFG.water.flatMap(x => x[1])), wRest = [...new Set(lines.flatMap(l => [l.b.room, ...(l.b.rooms || [])]))].filter(id => !inWater.has(id) && waterOf(id));
  const wPaid = S(water.map(x => x.paid)), wGot = S(water.map(x => x.got));

  const missing = [...CFG.elec.filter(([m]) => !has(rec.elecPaid?.[m])).map(([m]) => 'การไฟฟ้า ' + m), ...CFG.water.filter(([m]) => !has(rec.waterPaid?.[m])).map(([m]) => 'การประปา ' + m),
    ...common.flatMap(x => [!has(x.w) && 'น้ำ ' + x.id, !has(x.e) && 'ไฟ ' + x.id].filter(Boolean))];
  const util = r2(t.water + t.elec + t.fine + t.other), sum = r2(t.rent + util), n1 = r2(sum - cw - ce), n2 = r2(n1 - wPaid - t.elecPaid), bad = r2(rec.badDebt);
  return { period, rec, common, groups, rest, t, carry, slips, water, wRest, wRestGot: S(wRest.map(waterOf)), wPaid, wGot, missing, internal, sum: { rent: t.rent, util, sum, cw, ce, n1, wPaid, ePaid: t.elecPaid, n2, bad, net: r2(n2 - bad) } };
}

// ---------- แสดงผล (ใช้ทั้งจอและพิมพ์) ----------
export const CSS = `
.inf{--navy:#14324a;--mut:#5b6b79;--ln:#dfe5ea;--bad2:#c81e1e;color:#1c2b39;font-size:13.5px;line-height:1.45}
.inf .cd{background:#fff;border:1px solid var(--ln);border-radius:10px;overflow:hidden;margin-bottom:14px}
.inf .sx{overflow-x:auto}.inf table{border-collapse:collapse;width:100%}.inf th,.inf td{padding:6px 9px;border-bottom:1px solid var(--ln);vertical-align:middle;text-align:left}
.inf th{font-weight:600;font-size:12.5px;background:#eef2f5;white-space:nowrap}.inf .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.inf .sub{display:block;font-size:11.5px;color:var(--mut);font-weight:400}.inf .cod{font-weight:700;white-space:nowrap}
.inf .pur{background:#f5f0fb;color:#6d3fa9}.inf td.pur{border-left:1px solid #dccdf0;border-right:1px solid #dccdf0;font-weight:600}
.inf tr.com td:not(.pur){background:#f7f8f9;color:#526170}.inf .hold{color:#a84300;font-weight:600}.inf .miss{color:#a84300;font-weight:400;font-size:12px}
.inf tr.tot td{font-weight:700;background:#eef2f5;border-top:2px solid var(--navy);border-bottom:0}
.inf .sec{padding:9px 13px;border-bottom:1px solid var(--ln);display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap}.inf .sec b{font-size:15px}.inf .sec span{font-size:12.5px;color:var(--mut)}
.inf .gr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px;align-items:start}@media screen and (max-width:900px){.inf .gr{grid-template-columns:minmax(0,1fr)}}
.inf .wat .sec{background:#eef6fb;color:#0b6fa4}.inf .yel .sec{background:#fff8e1;color:#8a6100}.inf .brn .sec{background:#faf3ec;color:#7a4a21}
.inf .neg{color:var(--bad2)!important;font-weight:700}.inf .pos{color:#1f7a4d;font-weight:600}
.inf .brn td{border:0;padding:5px 13px}.inf .brn .minus td{color:#8b2c1c}.inf .brn .step td{border-top:1px solid #d9c3ad;font-weight:600}.inf .brn .rnet td{background:#7a4a21;color:#fff;font-size:17px;font-weight:700;padding:10px 13px}
.inf .stat td,.inf .stat th{text-align:right;padding:6px 7px}.inf .stat td:first-child,.inf .stat th:first-child{text-align:left;white-space:nowrap}.inf .stat .now{background:#fff8e1;font-weight:700}.inf .stat tr.h td{text-align:left;font-weight:600;background:#fafafa}
.inf .slip{font:inherit;font-size:12.5px;cursor:pointer;border:1px solid #64748b;color:#334155;background:#fff;border-radius:6px;padding:2px 9px;white-space:nowrap}.inf .slip:hover{background:#f3f6f8}
.inf .warn{background:#fff4d6;border:1px solid #ecd28a;border-radius:8px;padding:8px 13px;margin-bottom:12px;color:#6b4e00}`;
const PRINT = `@page{size:A4 landscape;margin:7mm}.inf{font-family:'IBM Plex Sans Thai',sans-serif;font-size:9px;-webkit-print-color-adjust:exact;print-color-adjust:exact}.inf *{-webkit-print-color-adjust:exact;print-color-adjust:exact}
.inf th,.inf td{padding:2px 4px}.inf th,.inf .sub,.inf .miss,.inf .sec span{font-size:8px}.inf .cd{border-radius:0;margin-bottom:8px}.inf .cd.k,.inf tr{break-inside:avoid}.inf .sx{overflow:visible}.inf .sec{padding:3px 6px}.inf .sec b{font-size:11px}
.inf .brn td{padding:2px 7px}.inf .brn .rnet td{font-size:12px;padding:5px 7px}.inf .stat td,.inf .stat th{padding:2px 4px}.inf .slip{border:0;padding:0;font-size:8px}.inf .warn{padding:3px 6px;margin-bottom:6px}`;

const MISS = '<span class="miss">ยังไม่กรอก</span>';
const td = (v, c = '') => `<td class="n ${c}">${v}</td>`;
const slipSum = l => S(l.map(x => x.p.amount));
function slipCell(d, p) {
  const k = slipKey(p), l = k ? d.slips[k] : null;
  if (!p.slipId && !l?.some(x => x.p.slipId)) return `<span class="sub">${esc(p.method || '')} · ไม่มีสลิป</span>`;
  return `<button type="button" class="slip" data-slip="${esc(k)}">ดูสลิป · ${l.length > 1 ? `รวม ${l.length} รายการ` : '1 รายการ'}</button>${l.length > 1 ? `<span class="sub">ยอดรวม ${f(slipSum(l))}</span>` : ''}`;
}
const meters = parts => parts?.length > 1 ? `<span class="sub">${parts.map(x => x.amount.toLocaleString('en-US')).join(' + ')}</span>` : '';

export function html(d) {
  const { t, sum: z } = d, O = t.other !== 0, F = v => v ? f(v) : '–';
  let body = '';
  d.groups.forEach(g => g.rows.length ? g.rows.forEach((x, i) => {
    const pur = i ? '' : `<td class="n pur" rowspan="${g.rows.length}">${!g.m ? '–<span class="sub">ไม่มีในผังมิเตอร์</span>' : `${has(g.paid) ? f(g.paid) : MISS}<span class="sub">มิเตอร์ ${esc(g.m)}</span>`}</td>`;
    if (x.com) { const c = x.com;
      body += `<tr class="com"><td>${esc(c.name)}</td><td class="cod">${c.id === c.name ? '' : esc(c.id)}</td><td></td><td></td><td></td>${td(has(c.w) ? f(c.w) : MISS)}${td(has(c.e) ? f(c.e) : MISS)}${pur}${O ? '<td></td>' : ''}${td(`<b>${f(r2(c.w) + r2(c.e))}</b>`)}<td colspan="5">ส่วนกลาง ไม่มีการโอน</td></tr>`; return; }
    const l = x.l, st = v => v.join('<br>');
    const note = [l.left > 0 ? `<span class="hold">${l.got ? 'คงค้าง' : 'ยกยอดไป'} ${f(l.left)}</span>${l.later.length ? `<span class="sub">จ่ายภายหลัง ${l.later.map(p => thDate(p.date)).join(', ')}</span>` : ''}` : '', l.pays.some(p => p.date < d.period + '-01') ? 'จ่ายล่วงหน้า' : '', esc(l.b.note || '')].filter(Boolean).join('<br>');
    body += `<tr><td>${esc(l.b.tenantName || '')}</td><td class="cod">${esc(x.id)}${l.b.rooms?.length > 1 ? `<span class="sub">รวม ${esc(l.b.rooms.filter(q => q !== x.id).join(', '))}</span>` : ''}</td>${td(F(l.gross))}${td(F(l.wht) + (l.est ? '<span class="sub">ประมาณ 5%</span>' : ''))}${td(F(l.rent))}${td(F(l.water) + meters(l.c.wParts))}${td(F(l.elec) + meters(l.c.eParts))}${pur}${O ? td(F(l.other)) : ''}${td(`<b>${f(l.total)}</b>`)}${td(st(l.pays.map(p => f(p.amount))) || '–')}<td style="white-space:nowrap">${st(l.pays.map(p => thDate(p.date)))}</td>${td(F(l.fine))}<td>${l.pays.filter((p, i, a) => a.findIndex(q => slipKey(q) && slipKey(q) === slipKey(p)) === i || !slipKey(p)).map(p => slipCell(d, p)).join('<br>')}</td><td>${note}</td></tr>`;
  }) : (body += `<tr class="com"><td colspan="2">${g.joined ? 'รวมในบิล ' + esc(g.joined) : 'ไม่มีบิลในเดือนนี้'}</td><td colspan="5"></td><td class="n pur">${has(g.paid) ? f(g.paid) : MISS}<span class="sub">มิเตอร์ ${esc(g.m)}</span></td>${O ? '<td></td>' : ''}<td colspan="6"></td></tr>`));
  body += `<tr class="tot"><td colspan="2">รวม</td>${[t.gross, t.wht, t.rent, t.water, t.elec].map(v => td(f(v))).join('')}${td(f(t.elecPaid), 'pur')}${O ? td(f(t.other)) : ''}${td(f(t.total))}${td(f(t.got))}<td></td>${td(F(t.fine))}<td></td><td>${t.left ? `<span class="hold">ค้าง ${f(t.left)}</span>` : ''}</td></tr>`;

  const df = v => v == null ? td('–') : td(f(v), v < 0 ? 'neg' : 'pos'), R = (c, l, x, y) => `<tr class="${c}"><td>${l}</td>${td(x == null ? '' : f(x))}${td(y == null ? '' : f(y))}</tr>`;
  const mo = Array.from({ length: 12 }, (_, i) => shiftPeriod(d.period, i - 11)), rs = mo.map(monthRec);
  const stat = (x, k) => `<tr><td>${esc(x.name)}${x.id === x.name ? '' : ` (${esc(x.id)})`}</td>${rs.map((r, i) => { const c = r.common?.[x.id] || {}, nt = c[k + 'n']; return `<td class="${i === 11 ? 'now' : ''}">${has(c[k + 'u']) ? Number(c[k + 'u']).toLocaleString('en-US') : '–'}${nt ? `<span class="sub">${esc(nt)}</span>` : ''}</td>`; }).join('')}</tr>`;
  const part = acc.current().floors.length > 0;   // เห็นเฉพาะบางโซน: ไม่แสดงสรุป เพราะยอดรับจะไม่ครบ
  return `<div class="inf">
${d.missing.length && !part ? `<div class="warn"><b>ยังกรอกไม่ครบ ${d.missing.length} ช่อง รายได้สุทธิยังไม่ใช่ยอดจริง:</b> ${d.missing.map(esc).join(' · ')}</div>` : ''}
<div class="cd"><div class="sx"><table><thead><tr><th>ผู้เช่า</th><th>เลขที่</th><th class="n">ค่าเช่าเต็ม</th><th class="n">หัก ณ ที่จ่าย</th><th class="n">1 · ค่าเช่าสุทธิ</th><th class="n">2 · รับค่าน้ำ</th><th class="n">3 · รับค่าไฟ</th><th class="n pur">จ่ายการไฟฟ้า</th>${O ? '<th class="n">อื่นๆ</th>' : ''}<th class="n">รวม 1+2+3${O ? '+อื่นๆ' : ''}</th><th class="n">รับเงินแล้ว</th><th>วันที่จ่าย</th><th class="n">ค่าปรับ</th><th>ใบโอนเงิน</th><th>หมายเหตุ</th></tr></thead><tbody>${body}</tbody></table></div></div>
${d.carry.length ? `<div class="cd k"><div class="sec"><b>ยอดยกมาจากเดือนก่อน</b><span>รับเงินในเดือนนี้ แต่ไม่นับเป็นรายได้ของเดือนนี้</span></div><div class="sx"><table><tr><th>ผู้เช่า</th><th>เลขที่</th><th>บิลเดือน</th><th class="n">รับเงิน</th><th class="n">หัก ณ ที่จ่าย</th><th>วันที่จ่าย</th><th>ใบโอนเงิน</th></tr>${d.carry.map(({ b, p }) => `<tr><td>${esc(b.tenantName || '')}</td><td class="cod">${esc(b.room)}</td><td>${periodLabel(b.period, true)}</td>${td(f(p.amount))}${td(F(r2(p.wht)))}<td>${thDate(p.date)}</td><td>${slipCell(d, p)}</td></tr>`).join('')}<tr class="tot"><td colspan="3">รวม</td>${td(f(S(d.carry.map(x => x.p.amount))))}<td colspan="3"></td></tr></table></div></div>` : ''}
${part ? '' : `<div class="gr"><div class="cd k wat"><div class="sec"><b>ส่วนต่างค่าน้ำประปา</b><span>รายได้น้อยกว่ารายจ่าย = ตัวสีแดง</span></div><div class="sx"><table><tr><th>มิเตอร์</th><th>รับจากคลัง</th><th class="n">จ่ายการประปา</th><th class="n">รับจากลูกค้า</th><th class="n">ส่วนต่าง</th></tr>
${d.water.map(x => `<tr><td class="cod">${esc(x.m)}</td><td>${x.ids.map(esc).join(', ')}</td>${td(has(x.paid) ? f(x.paid) : MISS)}${td(f(x.got))}${df(x.diff)}</tr>`).join('')}
<tr class="tot"><td colspan="2">รวม</td>${td(f(d.wPaid))}${td(f(d.wGot))}${df(d.water.every(x => x.diff != null) ? r2(d.wGot - d.wPaid) : null)}</tr></table></div>${d.wRest.length ? `<div style="padding:6px 13px" class="sub">ไม่รวมคลังที่ไม่มีในผังมิเตอร์: ${d.wRest.map(esc).join(', ')} รับค่าน้ำ ${f(d.wRestGot)}</div>` : ''}</div>
<div class="cd k brn"><div class="sec"><b>สรุปรายได้</b><span>คิดตามลำดับจากบนลงล่าง</span></div><table>
${R('', 'รายได้ค่าเช่า (หลังหัก ณ ที่จ่าย)', null, z.rent)}${R('', `รายได้ค่าน้ำ + ค่าไฟ + ค่าปรับ${O ? ' + อื่นๆ' : ''}`, null, z.util)}${R('step', 'รวมรายได้', null, z.sum)}
${R('minus', 'หัก ก) ค่าน้ำส่วนกลาง (สำนักงาน + บ้านคนงาน)', z.cw)}${R('minus', 'หัก ข) ค่าไฟส่วนกลาง (สำนักงาน + บ้านคนงาน)', z.ce, -r2(z.cw + z.ce))}${R('step', 'รวมรายได้หลังหัก ก) และ ข)', null, z.n1)}
${R('minus', 'หัก ค่าน้ำประปาจ่ายจริง', z.wPaid)}${R('minus', 'หัก ค่าไฟฟ้าจ่ายจริง', z.ePaid, -r2(z.wPaid + z.ePaid))}${R('step', 'รวมรายได้หลังหักค่าใช้จ่าย', null, z.n2)}${R('minus', 'หัก หนี้สูญ', null, z.bad ? -z.bad : 0)}${R('rnet', `รายได้สุทธิ${d.missing.length ? ' (ยังไม่ครบ)' : ''}`, null, z.net)}</table></div></div>
<div class="cd k yel"><div class="sec"><b>การใช้มิเตอร์ส่วนกลาง</b><span>12 เดือนล่าสุด · – = ยังไม่มีข้อมูล</span></div><div class="sx"><table class="stat"><tr><th>มิเตอร์</th>${mo.map(p => `<th>${periodLabel(p, true)}</th>`).join('')}</tr>
<tr class="h"><td colspan="13">น้ำประปา (ลบ.ม.)</td></tr>${d.common.map(x => stat(x, 'w')).join('')}<tr class="h"><td colspan="13">ไฟฟ้า (หน่วย)</td></tr>${d.common.map(x => stat(x, 'e')).join('')}</table></div></div>`}</div>`;
}

export function print(period) {
  const p = M.property(), d = incomeFull(period);
  return printInFrame(`<style>${CSS}${PRINT}</style><div class="inf" style="display:flex;justify-content:space-between;margin-bottom:6px"><div><b style="font-size:14px">ใบสรุปรายรับประจำเดือน ${periodLabel(period)}</b><br>${esc(SITE.legalName || p.name)}</div><div>พิมพ์วันที่ ${thDate(new Date().toISOString())}</div></div>${html(d)}`,
    doc => doc.querySelectorAll('.slip').forEach(b => { const s = doc.createElement('span'); s.textContent = b.textContent.replace('ดูสลิป', 'มีสลิป'); b.replaceWith(s); }));
}

export function excel(period) {
  const d = incomeFull(period), z = d.sum, v = x => has(x) ? r2(x) : '', rows = [];
  d.groups.forEach(g => g.rows.forEach((x, i) => { const e = i ? '' : v(g.paid);
    rows.push(x.com ? [x.com.name, x.id, '', '', '', v(x.com.w), v(x.com.e), e, '', r2(r2(x.com.w) + r2(x.com.e)), '', '', '', 'ส่วนกลาง']
      : [x.l.b.tenantName || '', x.id, x.l.gross, x.l.wht, x.l.rent, x.l.water, x.l.elec, e, x.l.other, x.l.total, x.l.got, x.l.pays.map(p => thDate(p.date)).join(' / '), x.l.fine, x.l.left > 0 ? `ค้าง ${x.l.left}` : '']); }));
  const t = d.t;
  downloadCsv(`สรุปรายรับ-${periodLabel(period)}.csv`, [[SITE.legalName || M.property().name], ['ใบสรุปรายรับประจำเดือน', periodLabel(period)], ...(d.missing.length ? [['ยังไม่กรอก', d.missing.join(' · ')]] : []), [],
    ['ผู้เช่า', 'เลขที่', 'ค่าเช่าเต็ม', 'หัก ณ ที่จ่าย', 'ค่าเช่าสุทธิ', 'รับค่าน้ำ', 'รับค่าไฟ', 'จ่ายการไฟฟ้า', 'อื่นๆ', 'รวม', 'รับเงินแล้ว', 'วันที่จ่าย', 'ค่าปรับ', 'หมายเหตุ'], ...rows,
    ['รวม', '', t.gross, t.wht, t.rent, t.water, t.elec, t.elecPaid, t.other, t.total, t.got, '', t.fine, ''], [],
    ['ยกมา', 'เลขที่', 'บิลเดือน', 'รับเงิน', 'วันที่จ่าย'], ...d.carry.map(({ b, p }) => [b.tenantName || '', b.room, periodLabel(b.period), r2(p.amount), thDate(p.date)]),
    ...(acc.current().floors.length ? [] : [[], ['มิเตอร์น้ำ', 'จ่ายการประปา', 'รับจากลูกค้า', 'ส่วนต่าง'], ...d.water.map(x => [x.m, v(x.paid), x.got, v(x.diff)]), ['รวม', d.wPaid, d.wGot], [],
      ['รายได้ค่าเช่า', z.rent], ['รายได้ค่าน้ำ+ค่าไฟ+ค่าปรับ+อื่นๆ', z.util], ['รวมรายได้', z.sum], ['หัก ก) ค่าน้ำส่วนกลาง', z.cw], ['หัก ข) ค่าไฟส่วนกลาง', z.ce], ['รวมหลังหัก ก) ข)', z.n1], ['หัก ค่าน้ำประปาจ่ายจริง', z.wPaid], ['หัก ค่าไฟฟ้าจ่ายจริง', z.ePaid], ['รวมหลังหักค่าใช้จ่าย', z.n2], ['หัก หนี้สูญ', z.bad], ['รายได้สุทธิ', z.net]])]);
}

// ---------- ดูสลิป ----------
async function showSlip(d, k) {
  const l = d.slips[k]; if (!l) return;
  const box = openModal(`<h3>🧾 ใบโอนเงิน ${thDate(l[0].p.date)}</h3><div class="inf"><table><tr><th>เลขที่</th><th>บิลเดือน</th><th>ใบเสร็จ</th><th class="n">จำนวนเงิน</th></tr>
    ${l.map(({ b, p }) => `<tr><td class="cod">${esc(b.room)}</td><td>${periodLabel(b.period, true)}</td><td>${esc(p.receiptNo || '-')}</td>${td(f(p.amount))}</tr>`).join('')}<tr class="tot"><td colspan="3">รวม</td>${td(f(slipSum(l)))}</tr></table></div>
    <div id="inf-ph" class="note" style="text-align:center;padding:16px">กำลังโหลดรูปสลิป…</div>`);
  const id = l.find(x => x.p.slipId).p.slipId, out = box.querySelector('#inf-ph');
  try {
    let ph = await db.getPhoto(id);
    if (!ph && isServerMode() && navigator.onLine) { const r = await api.call('getPhoto', { id }); ph = { id, dataUrl: r.dataUrl }; await db.putPhoto(ph); }
    if (!ph?.dataUrl) throw new Error('ไม่พบรูปสลิปในเครื่องนี้ (ต้องต่ออินเทอร์เน็ตเพื่อดึงจาก Google Drive)');
    const im = document.createElement('img'); im.src = ph.dataUrl; im.alt = 'สลิปโอนเงิน'; im.style.cssText = 'max-width:100%;max-height:70vh'; out.replaceChildren(im);
  } catch (e) { out.textContent = 'เปิดรูปสลิปไม่ได้: ' + e.message; }
}

// ---------- กรอกยอดประจำเดือน ----------
function openEntry(period, done) {
  const rec = monthRec(period), v = x => has(x) ? esc(x) : '', inp = (k, val, ph = 'บาท') => `<input class="input" type="number" step="0.01" min="0" data-k="${esc(k)}" value="${v(val)}" placeholder="${ph}" style="width:120px;text-align:right">`;
  const tbl = (title, list, key) => `<div style="min-width:0"><b>${title}</b><table class="tbl" style="width:100%">${list.map(([m, ids]) => `<tr><td style="white-space:normal"><b>${esc(m)}</b><br><span class="note">${ids.map(esc).join(', ')}</span></td><td class="n">${inp(key + '|' + m, rec[key + 'Paid']?.[m])}</td></tr>`).join('')}</table></div>`;
  const same = (key, id) => CFG[key].some(([m]) => m === id) ? `<button type="button" class="btn" data-same="${key}|${esc(id)}" title="ใช้ยอดเดียวกับบิลมิเตอร์ ${esc(id)}" style="padding:2px 6px">= บิล</button>` : '';
  const box = openModal(`<h3>✏️ กรอกยอด ${periodLabel(period)}</h3><p class="note" style="margin-top:0">ใส่ยอดตามบิลการไฟฟ้าและการประปาของเดือน${periodLabel(period)} ช่องที่ยังไม่มีบิลให้เว้นว่าง ถ้าไม่มียอดจริงให้ใส่ 0</p>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:16px">${tbl('จ่ายการไฟฟ้า', CFG.elec, 'elec')}${tbl('จ่ายการประปา', CFG.water, 'water')}</div>
    <div style="margin-top:14px"><b>ส่วนกลาง</b>${CFG.common.map(([id, name]) => { const c = rec.common?.[id] || {}; return `<div style="border-top:1px solid var(--line);padding:8px 0"><b>${esc(name)}</b>${id === name ? '' : ` (${esc(id)})`}
      ${[['w', 'น้ำ', 'ลบ.ม.', 'water'], ['e', 'ไฟ', 'หน่วย', 'elec']].map(([k, n, u, src]) => `<div class="toolbar" style="margin-top:5px"><span style="width:28px">${n}</span>${inp(`common|${id}|${k}`, c[k])}${same(src, id)}${inp(`common|${id}|${k}u`, c[k + 'u'], u)}<input class="input" data-k="${esc(`common|${id}|${k}n`)}" value="${esc(c[k + 'n'] || '')}" placeholder="หมายเหตุ" style="flex:1;min-width:110px"></div>`).join('')}</div>`; }).join('')}</div>
    <div class="toolbar" style="border-top:1px solid var(--line);padding-top:10px"><b>หนี้สูญ</b>${inp('badDebt', rec.badDebt)}</div>
    <div class="toolbar" style="justify-content:flex-end;margin-top:14px"><button type="button" class="btn" id="inf-x">ยกเลิก</button><button type="button" class="btn pri" id="inf-ok">บันทึก</button></div>`, { wide: true, sticky: true });
  const at = k => [...box.querySelectorAll('[data-k]')].find(x => x.dataset.k === k);
  box.querySelectorAll('[data-same]').forEach(b => b.onclick = () => { const [key, id] = b.dataset.same.split('|'), src = at(`${key}|${id}`).value; if (src === '') return toast('ยังไม่ได้กรอกยอดบิลมิเตอร์ ' + id); at(`common|${id}|${key === 'water' ? 'w' : 'e'}`).value = src; });
  box.querySelector('#inf-x').onclick = closeModal;
  box.querySelector('#inf-ok').onclick = async () => {
    const n = JSON.parse(JSON.stringify(monthRec(period))); n.elecPaid = n.elecPaid || {}; n.waterPaid = n.waterPaid || {}; n.common = n.common || {};
    for (const x of box.querySelectorAll('[data-k]')) {
      if (x.type === 'number' && (x.validity.badInput || Number(x.value) < 0)) { x.focus(); return toast('มีช่องที่ตัวเลขไม่ถูกต้อง'); }
      const [a, b, c] = x.dataset.k.split('|'), val = x.type === 'number' ? (x.value === '' ? '' : Number(x.value)) : x.value.trim();
      if (a === 'badDebt') n.badDebt = val; else if (a === 'common') (n.common[b] = n.common[b] || {})[c] = val; else n[a + 'Paid'][b] = val;
    }
    try { await db.put('settings', n); closeModal(); toast('บันทึกแล้ว'); done(); } catch (e) { toast(e.message, 4000); }
  };
}

// นำเข้าสถิติส่วนกลางย้อนหลังจากไฟล์ .json: เติมเฉพาะช่องที่ยังว่าง ไม่ทับค่าที่มีอยู่
async function importStats(file, done) {
  try {
    const j = JSON.parse(await file.text());
    if (j.format !== 'income-stats' || !j.months) throw new Error('ไฟล์นี้ไม่ใช่ไฟล์สถิติส่วนกลาง');
    const ids = new Set(CFG.common.map(x => x[0])); let cells = 0;
    for (const [p, list] of Object.entries(j.months)) {
      if (!/^\d{4}-\d{2}$/.test(p)) throw new Error('เดือนไม่ถูกต้อง: ' + p);
      const n = JSON.parse(JSON.stringify(monthRec(p))); n.common = n.common || {}; let c = 0;
      for (const [id, o] of Object.entries(list)) { if (!ids.has(id)) throw new Error('ไม่รู้จักมิเตอร์ ' + id);
        for (const k of ['wu', 'eu', 'wn', 'en']) { const cur = n.common[id]?.[k]; if (o[k] == null || (cur !== undefined && cur !== '' && cur !== null)) continue; (n.common[id] = n.common[id] || {})[k] = k.endsWith('u') ? Number(o[k]) : String(o[k]); c++; } }
      if (c) { await db.put('settings', n); cells += c; }
    }
    toast(cells ? `นำเข้าแล้ว ${cells} ช่อง` : 'ข้อมูลในไฟล์มีอยู่ครบแล้ว', 3500); done();
  } catch (e) { toast('นำเข้าไม่สำเร็จ: ' + e.message, 5000); }
}

export function screen(el, period, redraw) {
  const d = incomeFull(period);
  el.innerHTML = `<style>${CSS}</style><div class="top" style="margin-bottom:10px"><b>${esc(SITE.legalName || M.property().name)} · ใบสรุปรายรับประจำเดือน ${periodLabel(period)}</b>
    ${canEdit() ? '<div class="toolbar"><button class="btn pri" id="inf-edit">✏️ กรอกยอดไฟฟ้า/ประปา/ส่วนกลาง</button><button class="btn" id="inf-imp">นำเข้าสถิติย้อนหลัง</button><input type="file" id="inf-file" accept=".json" hidden></div>' : ''}</div>${html(d)}`;
  el.querySelectorAll('[data-slip]').forEach(b => b.onclick = () => showSlip(d, b.dataset.slip));
  const q = s => el.querySelector(s);
  if (q('#inf-edit')) { q('#inf-edit').onclick = () => openEntry(period, redraw); q('#inf-imp').onclick = () => q('#inf-file').click(); q('#inf-file').onchange = e => e.target.files[0] && importStats(e.target.files[0], redraw); }
}
