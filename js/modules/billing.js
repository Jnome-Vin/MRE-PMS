// จดมิเตอร์ → ออกใบแจ้งหนี้ → พิมพ์ / ส่ง LINE OA → รับชำระ (เต็ม/บางส่วน) → ใบเสร็จ
// รอบบิลแบบโปรแกรมเดิม: บิลเดือน M = ค่าเช่าเดือน M + น้ำไฟจากมิเตอร์ที่จดปลายเดือน M-1
import * as db from '../core/db.js';
import * as M from '../core/model.js';
import * as auth from '../core/auth.js';
import { isServerMode } from '../core/config.js';
import { docHtml, docCss, printDocs } from '../core/docs.js';
import { printInFrame } from '../core/printframe.js';
import { printIncomeSummary } from '../core/incomeReport.js';
import { esc, fmt, fmt0, toast, openModal, closeModal, confirmBox, periodLabel, periodOf, shiftPeriod, thDate, uid } from '../core/ui.js';
import * as api from '../core/api.js';
import { compress, fileToDataUrl, photoThumb } from './tenants.js';
import { decodeQR, parseSlipQR, parseSlipText, imageHash, findDuplicate, slipUses, contractSlipUses, slipSpent, sameCustomer, ocrLocal, verifySlip, slipIssues } from '../core/slip.js';

// บิลที่มีการรับชำระซึ่งผลตรวจสลิปไม่ผ่าน (และยังไม่ได้ยืนยัน)
export const hasSlipIssue = b => (b.payments || []).some(p => p.slipCheck && !p.slipCheck.acknowledged && slipIssues(p.slipCheck.checks).length);
// ผลตรวจสลิปเป็นรายการ ✅ / ⚠️ / ⛔
export const verifyHtml = checks => (checks || []).length ? `<div class="verify">${checks.map(c =>
  `<div class="v-${c.level}">${c.level === 'ok' ? '✅' : c.level === 'warn' ? '⚠️' : '⛔'} ${esc(c.text)}</div>`).join('')}</div>` : '';

let period = M.workingPeriod(), focusRoom = null, meterDate = new Date().toISOString().slice(0, 10);
const LINE_TXT = { queued: '⏳ รอส่ง LINE', sent: '✅ ส่ง LINE แล้ว', 'no-link': '⚠️ คลังยังไม่ผูก LINE' };
const isCommon = room => ['office', 'laundry'].includes(db.get('rooms', room)?.kind) && !M.tenantOf(room);

// บิลของคลังในเดือนที่เลือก (ถ้ายังไม่มีให้สร้างร่างในหน่วยความจำ)
// บิลร่าง: ถ้าเปลี่ยนสวิตช์ "ผู้เช่าขอน้ำประปา/ไฟฟ้าเอง" ในสัญญาหลังเริ่มจดมิเตอร์ ให้บิลร่างตามสัญญาล่าสุด (บิลที่ออกแล้วและเดือนที่ผ่านมาไม่เปลี่ยน)
function selfSync(b) {
  const t = M.tenantOf(b.room);
  if (b.status !== 'draft' || b.legacy || (b.payments || []).length || !t || b.tenantId !== t.id || b.period < new Date().toLocaleDateString('sv').slice(0, 7)) return b;
  if (!!b.noW === !!t.selfWater && !!b.selfE === !!t.selfElec) return b;
  const ms = M.meterSetup(t, b.room, b.period), o = { ...b };
  for (const [k, flag, prev, on] of [['w', 'noW', 'wPrev', ms.noW], ['e', 'selfE', 'ePrev', ms.selfE]]) {
    if (!!b[flag] === on) continue;
    o[flag] = on; o.mx = [...(o.mx || []).filter(m => m.k !== k), ...ms.mx.filter(m => m.k === k)];
    if (!on) o[prev] = ms[prev] ?? b[prev] ?? null;
  }
  if (o.mx?.length) o.mxSep = true;
  return o;
}
function billFor(r) {
  const ex = db.get('bills', M.billId(period, r.id));
  if (ex) return selfSync(M.syncDraft(ex));
  const t = M.tenantOf(r.id), pm = M.prevMeters(r.id, period), rt = M.roomRates(r, t);   // อัตราน้ำ/ไฟตามสัญญาผู้เช่า
  const lastName = db.all('bills').filter(b => b.room === r.id).sort((a, b) => b.period.localeCompare(a.period))[0]?.tenantName;
  const ms = M.meterSetup(t, r.id, period);   // มิเตอร์เพิ่ม · ไฟฟ้าเอง · อัตราตามสัญญาเช่าคลัง
  return M.syncDraft({ id: M.billId(period, r.id), period, room: r.id, tenantId: t?.id || '', tenantName: t?.name || lastName || r.label || '', lang: t?.lang || 'th',
    rent: t ? Number(t.rent ?? r.rent) || 0 : (r.kind === 'room' ? 0 : Number(r.rent) || 0),
    wPrev: ms.noW ? null : ms.wPrev !== undefined ? ms.wPrev : pm.w, wCur: null, wRate: rt.water, ePrev: ms.selfE ? null : ms.ePrev !== undefined ? ms.ePrev : pm.e, eCur: null, eRate: rt.elec,
    ...(ms.selfE ? { selfE: true } : {}), ...(ms.noW ? { noW: true } : {}), ...(ms.mx.length ? { mx: ms.mx, mxSep: true } : {}), ...(ms.tier ? { tier: ms.tier, wAdd: true } : {}),
    ...(t?.extraRooms?.length ? { rooms: M.roomsOfTenant(t) } : {}),   // สัญญาหลายคลัง: บิลรวมใบเดียว
    fridge: Number(t?.fridge) || 0, parking: Number(t?.parkingFee) || 0, items: [], payments: [], status: 'draft', _new: true });
}
// คลังร่วมในสัญญาเดียวกัน: ไม่มีบิลแยก (มิเตอร์อยู่ในบิลของคลังหลักเป็นมิเตอร์เพิ่ม) — ยกเว้นมีบิลเดิมของเดือนนั้นอยู่แล้ว
const hasBill = r => { const b = db.get('bills', M.billId(period, r.id)); return !!b && !M.absorbedDraft(b); };
const rowsFor = () => M.rooms().filter(r => hasBill(r) || (!M.isJoinedRoom(r.id) && (r.kind !== 'room' || M.tenantOf(r.id)))).map(billFor);

function prevUnits(room) {
  const b = db.all('bills').filter(x => x.room === room && x.period < period).sort((a, c) => c.period.localeCompare(a.period))[0];
  return b ? M.calcBill(b) : null;
}
const odd = b => { const c = M.calcBill(b), p = prevUnits(b.room);
  if ([...(c.wParts || []), ...(c.eParts || [])].some(m => m.u < 0)) return true;   // มิเตอร์ตัวใดตัวหนึ่งถอยหลัง
  return (c.wu != null && c.wu < 0) || (c.eu != null && c.eu < 0) || (p && c.eu != null && p.eu > 0 && c.eu > p.eu * 2.5) || (p && c.wu != null && p.wu > 0 && c.wu > p.wu * 3); };

// เก็บยอดที่คำนวณไว้ในบิลด้วย (ให้ Google Sheet อ่านง่าย)
async function save(b) {
  const { _new, ...rec } = b, c = M.calcBill(rec);
  return db.put('bills', { ...rec, ...(rec.mx?.length ? { mxSep: M.sepMeters(rec) } : {}), ...(rec.tier ? { wAdd: M.waterAdd(rec) } : {}), water: c.water, elec: c.elec, total: c.total, paidTotal: c.paid });
}

async function issue(b) {
  if (b.status !== 'draft') return b;
  return save({ ...b, status: 'issued', issuedAt: new Date().toISOString(), dueDate: M.dueDate(b.period), invoiceNo: b.invoiceNo || M.nextInvoiceNo(b.period) });
}

async function sendLine(list) {
  if (!isServerMode()) { toast('ต้องเชื่อม Google และตั้งค่า LINE OA ก่อน (เมนูตั้งค่า)', 4000); return false; }
  for (const b0 of list) {
    const b = await issue(b0);
    await save({ ...b, lineStatus: 'queued' });
    await db.queue({ kind: 'line', billId: b.id });
  }
  toast(navigator.onLine ? `กำลังส่ง ${list.length} บิลเข้า LINE…` : `บันทึกแล้ว — จะส่ง LINE ${list.length} บิลเมื่อมีอินเทอร์เน็ต`, 3500);
  return true;
}

// ส่งใบเสร็จรับเงินของการชำระ 1 รายการเข้า LINE
const RCPT_TXT = { queued: '⏳ รอส่งใบเสร็จ', sent: '✅ ส่งใบเสร็จแล้ว', 'no-link': '⚠️ ยังไม่ผูก LINE' };
async function sendReceipt(b, p) {
  if (!isServerMode()) { toast('ต้องเชื่อม Google และตั้งค่า LINE OA ก่อน (เมนูตั้งค่า)', 4000); return false; }
  const cur = db.get('bills', b.id);
  if (!p.receiptNo || !(cur?.payments || []).some(q => q.receiptNo === p.receiptNo)) { toast('ไม่พบรายการชำระนี้ กรุณาปิดแล้วเปิดใหม่', 4000); return false; }
  await save({ ...cur, payments: cur.payments.map(q => q.receiptNo === p.receiptNo ? { ...q, rcptLine: 'queued' } : q) });
  await db.queue({ kind: 'line', billId: b.id, receiptNo: p.receiptNo });
  toast(navigator.onLine ? `กำลังส่งใบเสร็จ ${p.receiptNo} เข้า LINE…` : `บันทึกแล้ว — จะส่งใบเสร็จ ${p.receiptNo} เมื่อมีอินเทอร์เน็ต`, 3500);
  return true;
}

// ---------- รับชำระเงิน: ช่องทาง ยอด ค่าปรับ รายการอื่น ชำระบางส่วน แนบสลิป / ให้ AI อ่านสลิป ----------
const METHODS = ['โอนเงิน', 'พร้อมเพย์ / สแกน QR', 'เงินสด', 'เช็ค', M.DEPOSIT_METHOD];
const METHOD_ICON = { 'โอนเงิน': '🏦', 'พร้อมเพย์ / สแกน QR': '📱', 'เงินสด': '💵', 'เช็ค': '🧾', [M.DEPOSIT_METHOD]: '🔐' };
// ชื่อบิลที่แสดงเมื่อรับรวมหลายใบ (แอปที่แยกบิลค่าเช่า/น้ำ-ไฟ จะต่อท้ายด้วยชนิดบิล)
const kindOf = b => M.kindName?.(b) || '';
const billLabel = b => `คลัง ${b.room}${kindOf(b) ? ' · ' + kindOf(b) : ''}`;
export async function openPayment(b, done) {
  if (!M.calcBill(b).ready) return toast('ยังจดมิเตอร์ไม่ครบ ออกบิลไม่ได้');
  const c = M.calcBill(b), today = new Date().toISOString().slice(0, 10);
  const lateDays = Math.max(0, Math.floor((new Date(today) - new Date(b.dueDate || M.dueDate(b.period))) / 864e5));
  let extras = [], slip = null, ai = null;
  // บิลอื่นของผู้เช่ารายเดียวกันที่ออกแล้วและยังค้าง (คลังอื่น / เดือนอื่น / ค่าเช่า ↔ น้ำ-ไฟ) — โอนก้อนเดียวตัดได้หลายใบ
  const others = db.all('bills', { full: true }).filter(x => x.id !== b.id && x.status === 'issued' && sameCustomer(b, x))
    .map(x => ({ b: x, bal: M.calcBill(x).balance })).filter(o => o.bal > 0)
    .sort((x, y) => (y.b.period === b.period) - (x.b.period === b.period) || x.b.period.localeCompare(y.b.period) || String(x.b.room).localeCompare(String(y.b.room), 'th', { numeric: true }));
  const box = openModal(`<h3>💰 รับชำระเงิน — คลัง ${b.room}${kindOf(b) ? ' · ' + kindOf(b) : ''}</h3>
    <p class="note" style="margin-top:-8px">${esc(b.tenantName)} · บิล${periodLabel(b.period)} · เลขที่ ${esc(b.invoiceNo || '-')}</p>
    <div class="kpis" style="margin-bottom:8px">
      <div class="card kpi"><div class="v" style="font-size:20px">฿${fmt(c.total)}</div><div class="l">ยอดบิล</div></div>
      <div class="card kpi"><div class="v" style="font-size:20px">฿${fmt(c.paid)}</div><div class="l">ชำระแล้ว</div></div>
      <div class="card kpi"><div class="v" style="font-size:20px;color:var(--bad)">฿${fmt(c.balance)}</div><div class="l">ค้างชำระ${lateDays ? ` · เกินกำหนด ${lateDays} วัน` : ''}</div></div></div>
    ${others.length ? `<div class="card" style="padding:10px 12px;margin-bottom:10px"><b>รับรวมกับบิลอื่นของผู้เช่ารายนี้</b>
      <div class="note">โอนก้อนเดียวจ่ายหลายคลัง ให้ติ๊กทุกใบที่รวมอยู่ในยอดโอน · ออกใบเสร็จแยกคนละใบ · แสดงเฉพาะบิลที่ออกใบแจ้งหนี้แล้วและยังค้าง</div>
      <div style="max-height:200px;overflow:auto;margin-top:6px">${others.map((o, i) => `<label style="display:flex;gap:10px;align-items:center;padding:4px 0"><input type="checkbox" data-oth="${i}" style="width:auto">
        <span style="flex:1"><b>${esc(billLabel(o.b))}</b> <span class="note">${periodLabel(o.b.period, true)} · เลขที่ ${esc(o.b.invoiceNo || '-')}</span></span><b>฿${fmt(o.bal)}</b></label>`).join('')}</div></div>` : ''}
    <form class="form" onsubmit="return false">
      <label>ค่าปรับ</label><input id="py-fine" type="number" min="0" step="10" value="0" placeholder="บาท">
      <label class="full" style="display:flex;justify-content:space-between;align-items:center"><span>รายการอื่น</span><button class="btn sm" type="button" id="py-add">＋ เพิ่มรายการ</button></label>
      <div class="full" id="py-extras"></div>
      <label>ช่องทางชำระ</label><div class="seg" id="py-methods" style="flex-wrap:wrap">${METHODS.map((m, i) => `<button type="button" data-m="${m}" class="${i === 0 ? 'on' : ''}">${METHOD_ICON[m]} ${m}</button>`).join('')}</div>
      <label class="py-dep" hidden>เงินประกัน</label><div class="py-dep note" hidden id="py-depinfo"></div>
      <label class="py-cash" hidden>รับเงินมา</label><div class="py-cash toolbar" hidden><input class="input" id="py-given" type="number" min="0" step="1" placeholder="บาท" style="width:140px;text-align:right">
        <span>เงินทอน <b id="py-change" style="font-size:18px">-</b></span></div>
      <label class="full py-slip" style="margin-top:4px">หลักฐานการโอน (สลิป)</label>
      <div class="full photo-box py-slip" id="py-slipbox"><div id="py-slipview"><p class="note" style="margin:0">ไม่บังคับ — แนบสลิปแล้วระบบอ่าน QR ตรวจสลิปซ้ำ และอ่านยอด วันที่ เลขอ้างอิงให้</p></div>
        <div class="acts" style="justify-content:center">
          <label class="btn" for="py-file">📎 แนบสลิป</label><input id="py-file" type="file" accept="image/*" hidden>
          <label class="btn" for="py-cam">📷 ถ่ายรูป</label><input id="py-cam" type="file" accept="image/*" capture="environment" hidden>
          <button class="btn" type="button" id="py-ocr" disabled title="ฟรี — ใช้ Google OCR (ต้องเชื่อม Google)">🔍 อ่านซ้ำด้วย Google</button>
          ${M.property().claudeSlip ? '<button class="btn" type="button" id="py-ai" disabled title="แม่นกว่า มีค่าใช้จ่ายต่อสลิป">🤖 Claude อ่าน</button>' : ''}</div>
        <div class="note" id="py-aimsg"></div></div>
      <div class="full card py-slip" id="py-reuse" style="padding:10px 12px" hidden><b>🔗 สลิปนี้ตัดบิลของผู้เช่ารายนี้ไปแล้วบางส่วน</b><div id="py-uses" class="note"></div>
        <div class="toolbar" style="margin-top:6px"><span>ยอดโอนทั้งก้อนตามสลิป</span><input class="input" id="py-total" type="number" min="0" step="0.01" placeholder="บาท" style="width:140px;text-align:right"><b id="py-remain"></b></div></div>
      <label>วันที่ชำระ</label><input id="py-date" type="date" value="${today}" max="${today}">
      <label class="req">จำนวนเงินที่รับ</label><input id="py-amt" type="number" min="0" step="0.01">
      <label>เลขอ้างอิง / หมายเหตุ</label><input id="py-ref" placeholder="เช่น เลขที่รายการจากสลิป">
    </form>
    <div class="card" style="margin-top:12px;padding:12px">
      <div class="toolbar" style="justify-content:space-between"><span>ยอดที่ต้องชำระทั้งหมด</span><b id="py-due"></b></div>
      <div class="toolbar" style="justify-content:space-between;margin-top:4px;font-size:17px"><span id="py-lbl"></span><b id="py-left"></b></div>
      <div class="note" id="py-split" hidden style="margin-top:6px"></div></div>
    <div class="card" id="py-short" style="margin-top:10px;padding:10px 12px" hidden>
      <b style="color:var(--bad)">⚠️ ยอดชำระไม่ครบ — ขาด <span id="py-shortamt"></span></b>
      <div style="margin:6px 0 4px">มีหัก ณ ที่จ่ายหรือไม่?</div>
      <label style="display:block"><input type="radio" name="py-sa" value="wht"> มี — หัก ณ ที่จ่าย</label>
      <div id="py-whtm" style="margin:4px 0 6px 22px" hidden></div>
      <div id="py-whtbox" class="toolbar" style="margin:4px 0 6px 22px" hidden><span id="py-whtlbl">จำนวน</span><input class="input" id="py-wht" type="number" min="0" step="0.01" placeholder="บาท" style="width:130px;text-align:right"><span>บาท</span><span id="py-whtmsg" class="note"></span></div>
      <label style="display:block"><input type="radio" name="py-sa" value="none"> ไม่มี — บันทึกเป็นชำระบางส่วน และคงยอดค้างไว้</label></div>
    <div class="card" id="py-over" style="margin-top:10px;padding:10px 12px" hidden>
      <b style="color:var(--bad)">⚠️ <span id="py-overlbl"></span> <span id="py-overamt"></span></b>
      <div style="margin:6px 0 4px">จะจัดการยอดที่เกินอย่างไร?</div>
      <div class="note" id="py-overhint" hidden style="margin-bottom:4px">💡 ผู้เช่ารายนี้ยังมีบิลค้างใบอื่น ถ้าโอนรวมมา ให้ติ๊กเลือกในกรอบ "รับรวมกับบิลอื่น" ด้านบน</div>
      <label style="display:block"><input type="radio" name="py-oa" value="transfer"> โอนเงินคืน</label>
      <label style="display:block"><input type="radio" name="py-oa" value="cash"> คืนเป็นเงินสด</label>
      <label style="display:block"><input type="radio" name="py-oa" value="other"> เป็นค่าใช้จ่ายอื่นๆ ที่จ่ายเพิ่มเข้ามา</label>
      <input class="input" id="py-oname" placeholder="ชื่อค่าใช้จ่าย เช่น ค่ากุญแจหาย" style="width:100%;margin:4px 0" hidden>
      <input class="input" id="py-onote" placeholder="หมายเหตุ (ไม่บังคับ)" style="width:100%;margin-top:4px"></div>
    <div id="py-verify"></div>
    <div class="err" id="py-err"></div>
    <div class="form-acts"><button class="btn" id="py-x">ยกเลิก</button>
      <button class="btn cash" id="py-cashfull" title="รับเงินสดเต็มยอด บันทึก และพิมพ์ใบเสร็จทันที">💵 รับเงินสดเต็มจำนวน</button>
      <button class="btn" id="py-ok">บันทึกรับชำระ</button><button class="btn pri" id="py-print">บันทึก + พิมพ์ใบเสร็จ</button></div>`, { wide: true });
  const $b = s => box.querySelector(s), num = s => Number($b(s).value) || 0;
  const dueOwn = () => Math.round((c.balance + num('#py-fine') + extras.reduce((a, o) => a + (Number(o.amount) || 0), 0)) * 100) / 100;
  const r2 = n => Math.round(n * 100) / 100;
  const picked = () => others.filter((o, i) => $b(`[data-oth="${i}"]`).checked);
  const due = () => r2(dueOwn() + picked().reduce((a, o) => a + o.bal, 0));
  // รับรวมหลายบิล: หัก ณ ที่จ่ายกรอกแยกแต่ละบิล · เงินตัดใบที่เปิดอยู่ให้ครบก่อน แล้วตัดใบอื่นตามลำดับ (แสดงให้เห็นก่อนบันทึก)
  const whtOf = id => shortAns === 'wht' ? Number([...box.querySelectorAll('[data-wht]')].find(x => x.dataset.wht === id)?.value) || 0 : 0;
  const split = cash => [{ b, bal: dueOwn() }, ...picked()].map(o => {
    const wht = whtOf(o.b.id), need = r2(o.bal - wht), amount = Math.max(0, Math.min(cash, need)); cash = r2(cash - amount);
    return { b: o.b, wht, amount, left: r2(need - amount), bad: need < 0 };
  });
  const drawWht = () => {
    const old = Object.fromEntries([...box.querySelectorAll('[data-wht]')].map(x => [x.dataset.wht, x.value]));
    $b('#py-whtm').innerHTML = picked().length ? [b, ...picked().map(o => o.b)].map(x => `<div class="toolbar" style="margin-bottom:4px"><span style="flex:1">${esc(billLabel(x))} <span class="note">${periodLabel(x.period, true)}</span></span>
      <input class="input" data-wht="${esc(x.id)}" type="number" min="0" step="0.01" value="${esc(old[x.id] || '')}" placeholder="บาท" style="width:130px;text-align:right"></div>`).join('') : '';
    box.querySelectorAll('[data-wht]').forEach(x => x.oninput = () => { sumWht(); calc(); renderVerify(); });
    $b('#py-wht').readOnly = !!picked().length; $b('#py-whtlbl').textContent = picked().length ? 'รวม' : 'จำนวน';
    sumWht();
  };
  const sumWht = () => { if (picked().length) $b('#py-wht').value = r2([...box.querySelectorAll('[data-wht]')].reduce((a, x) => a + (Number(x.value) || 0), 0)) || ''; };
  // สลิปที่ตัดบิลของผู้เช่ารายเดียวกันไปแล้วบางส่วน → ใช้ส่วนที่เหลือได้ ไม่เกินยอดโอนทั้งก้อน
  let reuse = null;
  const remain = () => reuse ? r2(num('#py-total') - reuse.used) : 0;
  const drawReuse = () => {
    $b('#py-reuse').hidden = !reuse || method === 'เงินสด' || method === M.DEPOSIT_METHOD; if (!reuse) return;
    $b('#py-uses').innerHTML = reuse.uses.map(u => `• ${esc(billLabel(u.bill))} ${periodLabel(u.bill.period, true)} ฿${fmt(slipSpent(u.payment))} (${esc(u.payment.receiptNo || '-')})`).join('<br>') + `<br>รวมตัดไปแล้ว ฿${fmt(reuse.used)}`;
    const t = num('#py-total'), l = remain();
    $b('#py-remain').textContent = !t ? 'กรุณากรอกยอดตามสลิป' : l > 0 ? `เหลือใช้ได้ ฿${fmt(l)}` : 'สลิปนี้ใช้ครบยอดแล้ว';
    $b('#py-remain').style.color = l > 0 ? 'var(--ok)' : 'var(--bad)';
  };
  let method = METHODS[0], amtTouched = false, shortAns = '', overAct = '';
  const whtAmt = () => shortAns === 'wht' ? num('#py-wht') : 0;
  const shortBy = () => $b('#py-amt').value === '' ? 0 : Math.max(0, r2(due() - num('#py-amt')));   // ยอดรับน้อยกว่าที่ต้องชำระ
  const overBy = () => Math.max(0, r2(num('#py-amt') - due()));                                      // ยอดรับมากกว่าที่ต้องชำระ
  let calc = () => {
    const d = due(); if (!amtTouched) $b('#py-amt').value = d;
    $b('#py-err').textContent = '';
    const empty = $b('#py-amt').value === '', short = shortBy(), over = overBy(), wht = whtAmt();
    const left = r2(d - num('#py-amt') - wht), viaCash = method === 'เงินสด';
    $b('#py-due').textContent = '฿' + fmt(d);
    // ห้ามแจ้งว่าชำระครบเมื่อยอดไม่ตรง หรือยังไม่รู้ยอดที่รับจริง
    $b('#py-lbl').textContent = empty ? 'ยังไม่ได้กรอกยอดเงินที่รับ' : left > 0 ? 'ยอดชำระไม่ครบ — ขาด' : over ? (viaCash ? 'ยอดรับเกินมา' : 'ยอดโอนเกินมา')
      : left < 0 ? 'หัก ณ ที่จ่ายมากกว่าส่วนต่าง' : wht ? `ชำระครบ (รวมหัก ณ ที่จ่าย ฿${fmt(wht)})` : 'ชำระครบ';
    $b('#py-left').textContent = empty ? '-' : left ? '฿' + fmt(Math.abs(left)) : '✔';
    $b('#py-left').style.color = empty || left ? 'var(--bad)' : 'var(--ok)';
    $b('#py-short').hidden = !short; $b('#py-over').hidden = !over;
    $b('#py-shortamt').textContent = '฿' + fmt(short); $b('#py-overamt').textContent = '฿' + fmt(over);
    $b('#py-overlbl').textContent = viaCash ? 'ยอดรับเกินมา' : 'ยอดโอนเกินมา';
    $b('#py-whtbox').hidden = shortAns !== 'wht'; $b('#py-whtm').hidden = shortAns !== 'wht' || !picked().length;
    $b('#py-overhint').hidden = picked().length === others.length;
    const sp = picked().length && !empty ? split(Math.min(num('#py-amt'), d)) : null;
    $b('#py-split').hidden = !sp;
    if (sp) $b('#py-split').innerHTML = sp.map(s => `<div>• ตัด${esc(billLabel(s.b))} ฿${fmt(s.amount)}${s.wht ? ` + หัก ณ ที่จ่าย ฿${fmt(s.wht)}` : ''}${s.left > 0 ? ` <b style="color:var(--bad)">(ยังค้าง ฿${fmt(s.left)})</b>` : ''}</div>`).join('');
    drawReuse();
    $b('#py-oname').hidden = overAct !== 'other';
    $b('#py-whtmsg').textContent = shortAns !== 'wht' || !wht ? '' : left > 0 ? `ยังขาดอีก ฿${fmt(left)}` : left < 0 ? 'มากกว่าส่วนต่าง' : 'พอดีกับส่วนต่าง';
  };
  // ส่วนต่างถูกระบุวิธีจัดการแล้วหรือยัง
  const diffHandled = () => shortBy() ? (shortAns === 'none' || (shortAns === 'wht' && whtAmt() > 0 && whtAmt() <= shortBy())) : overBy() ? !!overAct : false;
  const drawExtras = () => {
    $b('#py-extras').innerHTML = extras.map((o, i) => `<div class="toolbar" style="margin-bottom:6px">
      <input class="input" data-x="${i}" data-k="name" value="${esc(o.name)}" placeholder="รายการ เช่น ค่ากุญแจหาย" style="flex:1;min-width:160px">
      <input class="input" data-x="${i}" data-k="amount" type="number" value="${o.amount}" placeholder="บาท" style="width:110px;text-align:right">
      <button class="btn sm" type="button" data-xrm="${i}">✕</button></div>`).join('');
    box.querySelectorAll('[data-x]').forEach(inp => inp.oninput = () => { extras[+inp.dataset.x][inp.dataset.k] = inp.value; calc(); });
    box.querySelectorAll('[data-xrm]').forEach(x => x.onclick = () => { extras.splice(+x.dataset.xrm, 1); drawExtras(); calc(); });
  };
  $b('#py-add').onclick = () => { extras.push({ name: '', amount: '' }); drawExtras(); box.querySelector(`[data-x="${extras.length - 1}"][data-k="name"]`).focus(); };
  $b('#py-fine').oninput = calc;
  box.querySelectorAll('[data-oth]').forEach(x => x.onchange = () => { drawWht(); calc(); renderVerify(); });
  $b('#py-amt').oninput = () => { amtTouched = true; calc(); };

  // ช่องทางชำระ: เงินสด → แสดงช่องรับเงินมา/เงินทอน · หักเงินประกัน → แสดงยอดประกันคงเหลือ · ทั้งสองแบบซ่อนส่วนสลิป
  const tenant = db.get('tenants', b.tenantId) || M.tenantOf(b.room), depLeft = M.depositLeft(tenant);
  const setMethod = m => {
    method = m;
    box.querySelectorAll('#py-methods [data-m]').forEach(x => x.classList.toggle('on', x.dataset.m === m));
    const cash = m === 'เงินสด', dep = m === M.DEPOSIT_METHOD;
    box.querySelectorAll('.py-cash').forEach(x => x.hidden = !cash);
    box.querySelectorAll('.py-dep').forEach(x => x.hidden = !dep);
    box.querySelectorAll('.py-slip').forEach(x => x.hidden = cash || dep);
    if (dep) {
      $b('#py-depinfo').innerHTML = tenant ? `เงินประกัน ฿${fmt(tenant.deposit)} · หักไปแล้ว ฿${fmt(M.depositUsed(tenant))} · <b style="color:var(--ok)">คงเหลือใช้ได้ ฿${fmt(depLeft)}</b>`
        : '<span style="color:var(--bad)">ไม่พบผู้เช่าของบิลนี้</span>';
      if (!amtTouched || num('#py-amt') > depLeft) { $b('#py-amt').value = Math.min(due(), depLeft); amtTouched = true; }
    }
    if (cash) $b('#py-given').focus();
    calc();
  };
  box.querySelectorAll('#py-methods [data-m]').forEach(x => x.onclick = () => setMethod(x.dataset.m));
  const calcChange = () => {
    const given = num('#py-given'), amt = num('#py-amt');
    $b('#py-change').textContent = given ? (given >= amt ? '฿' + fmt(given - amt) : 'รับเงินไม่พอ') : '-';
    $b('#py-change').style.color = given && given < amt ? 'var(--bad)' : 'var(--ok)';
  };
  $b('#py-given').oninput = calcChange;
  const calc0 = calc; calc = () => { calc0(); calcChange(); };
  calc();

  // สลิป
  // สลิป: แนบแล้วอ่าน QR ทันที (ฟรี ในเครื่อง) + ตรวจสลิปซ้ำ → ปุ่มอ่านยอดด้วย OCR ฟรี / Claude (ถ้าเปิดใช้)
  let slipRef = '', slipHash = '', dup = null, slipRead = null, checks = [];
  const msg = h => { $b('#py-aimsg').innerHTML = h; };
  // ตรวจสลิปเทียบยอดที่ต้องชำระ / ยอดที่บันทึก / งวดของบิล
  const renderVerify = () => {
    const acked = !!$b('#py-ack')?.checked;   // คงสถานะติ๊กยืนยันไว้เมื่อวาดใหม่
    if (!slipRead) { checks = []; $b('#py-verify').innerHTML = ''; return; }
    checks = verifySlip(slipRead, { amount: num('#py-amt'), date: $b('#py-date').value }, { ...M.payWindow(b), expected: r2(due() - whtAmt()), handled: diffHandled() });
    if (reuse) {   // ใช้ส่วนที่เหลือของสลิป: เทียบยอดทั้งก้อน และผลรวมที่ตัดทุกบิล แทนการเทียบกับบิลใบเดียว
      const t = num('#py-total'), sum = r2(reuse.used + num('#py-amt'));
      checks = [...(slipRead.amount > 0 ? [t === slipRead.amount ? { level: 'ok', key: 'amount', text: `ยอดในสลิป ฿${fmt(slipRead.amount)} ตรงกับยอดโอนทั้งก้อน` }
        : { level: 'bad', key: 'amount', text: `ยอดในสลิป ฿${fmt(slipRead.amount)} ไม่ตรงกับยอดโอนทั้งก้อนที่กรอก ฿${fmt(t)}` }] : checks.filter(k => k.key === 'amount')),
        { level: sum > t ? 'bad' : 'ok', key: 'due', text: `ตัดไปแล้ว ฿${fmt(reuse.used)} + ครั้งนี้ ฿${fmt(num('#py-amt'))} = ฿${fmt(sum)} จากยอดโอน ฿${fmt(t)}${t > sum ? ` (เหลือ ฿${fmt(r2(t - sum))})` : ''}` },
        ...checks.filter(k => !['amount', 'due'].includes(k.key))];
    }
    const bad = slipIssues(checks).length;
    $b('#py-verify').innerHTML = `<div class="card" style="margin-top:10px;padding:10px 12px"><b>ผลตรวจสลิป</b>${verifyHtml(checks)}
      ${bad ? `<label style="display:flex;gap:8px;align-items:center;margin-top:6px;color:var(--bad)"><input type="checkbox" id="py-ack" ${acked ? 'checked' : ''}> ตรวจสอบแล้ว ยืนยันบันทึกแม้ผลตรวจไม่ผ่าน</label>` : ''}</div>`;
  };
  ['#py-amt', '#py-date', '#py-fine', '#py-wht'].forEach(s => $b(s).addEventListener('input', renderVerify));
  $b('#py-wht').addEventListener('input', () => { calc(); renderVerify(); });
  box.querySelectorAll('[name="py-sa"]').forEach(x => x.onchange = () => { shortAns = x.value; calc(); renderVerify(); if (shortAns === 'wht') $b('#py-wht').focus(); });
  box.querySelectorAll('[name="py-oa"]').forEach(x => x.onchange = () => { overAct = x.value; calc(); renderVerify(); });
  const showDup = () => dup?.contract ? msg(`⛔ <b>สลิปนี้บันทึกเป็นเงินจอง / เงิน ณ วันทำสัญญาไว้แล้ว</b> — สัญญาคลัง ${esc(dup.contract.tenant.room)} ฿${fmt(dup.contract.entry.amount)}${mi ? ' · ใช้ปุ่ม "ใช้เงินที่รับวันทำสัญญา" ด้านบนแทนการแนบสลิป' : ''}`) : dup && msg(`⛔ <b>สลิปนี้เคยใช้แล้ว</b> — คลัง ${dup.bill.room} บิล${periodLabel(dup.bill.period, true)} รับเมื่อ ${thDate(dup.payment.date)} ฿${fmt(dup.payment.amount)} (${esc(dup.payment.receiptNo || '')})`);
  // ค้นว่าสลิปนี้เคยใช้หรือไม่: ผู้เช่ารายเดียวกันแต่คนละบิล → ใช้ส่วนที่เหลือได้ · กรณีอื่น → สลิปซ้ำ
  const checkDup = () => {
    const uses = slipUses({ ref: slipRef, hash: slipHash }), ok = uses.length && uses.every(u => u.bill.id !== b.id && sameCustomer(b, u.bill));
    const cu = uses.length ? null : contractSlipUses({ ref: slipRef, hash: slipHash })[0];   // สลิปที่บันทึกไว้ในสัญญาแล้ว
    dup = ok ? null : uses[0] || (cu ? { contract: cu } : null);
    reuse = ok ? { uses, used: r2(uses.reduce((a, u) => a + slipSpent(u.payment), 0)) } : null;
    drawReuse();
  };
  $b('#py-total').oninput = () => { const l = remain(); $b('#py-amt').value = l > 0 ? l : ''; amtTouched = true; calc(); renderVerify(); };
  const applyRead = (r, source) => {
    if (r.reference && !slipRef) { slipRef = r.reference; checkDup(); }
    if (r.amount > 0 && reuse) { $b('#py-total').value = r.amount; $b('#py-amt').value = remain() > 0 ? remain() : ''; amtTouched = true; }
    else if (r.amount > 0) { $b('#py-amt').value = r.amount; amtTouched = true; }
    if (/^\d{4}-\d{2}-\d{2}$/.test(r.date)) $b('#py-date').value = r.date;
    $b('#py-ref').value = [slipRef || r.reference, r.from_bank && 'จาก ' + r.from_bank].filter(Boolean).join(' · ');
    setMethod('โอนเงิน'); calc();
    slipRead = { amount: r.amount, date: r.date, time: r.time, ref: r.reference, source };
    renderVerify();
    if (dup) return showDup();
    msg(`✅ ${source}: ${r.amount > 0 ? `<b>฿${fmt(r.amount)}</b>` : '<span style="color:var(--bad)">อ่านยอดไม่ได้ กรุณากรอกยอดตามสลิป</span>'}${r.date ? ' · ' + esc(r.date) : ''} ${esc(r.time || '')}${slipRef ? ' · อ้างอิง ' + esc(slipRef) : ''} — <b>กรุณาตรวจทานก่อนบันทึก</b>`);
  };
  const onSlip = async e => {
    const f = e.target.files[0]; if (!f) return;
    fromC = null; if ($b('#py-fromc')) $b('#py-fromc').textContent = 'ใช้เงินที่รับวันทำสัญญา';
    slip = await compress(await fileToDataUrl(f), 1600); ai = null; slipRef = ''; slipHash = ''; dup = null; reuse = null; slipRead = null; $b('#py-total').value = ''; renderVerify();
    $b('#py-amt').value = ''; amtTouched = true; calc();   // แนบสลิปแล้วล้างยอดที่เติมไว้ ห้ามถือว่ายอดบิลคือยอดในสลิป
    $b('#py-slipview').innerHTML = `<img class="thumb" style="margin:0 auto;max-height:260px;width:auto" src="${slip}" alt="สลิป">`;
    $b('#py-ocr').disabled = false; if ($b('#py-ai')) $b('#py-ai').disabled = false;
    msg('🔍 กำลังอ่าน QR บนสลิป…');
    slipHash = await imageHash(slip);
    let qr = null;
    try { qr = parseSlipQR(await decodeQR(slip)); } catch {}
    if (qr) { slipRef = qr.ref; $b('#py-ref').value = `${qr.ref} · จาก ${qr.bank}`; setMethod('โอนเงิน'); }
    checkDup();
    if (dup) return showDup();
    const qrTxt = qr ? `QR สลิป: ธนาคาร${esc(qr.bank)} · เลขอ้างอิง ${esc(qr.ref)} · ${reuse ? 'ใช้ตัดบิลไปแล้วบางส่วน' : 'ยังไม่เคยใช้'}` : 'ไม่พบ QR ของสลิป';
    // อ่านยอด/วันที่ในเครื่อง (ฟรี) ทันที
    msg(`${qrTxt}<br>🔍 กำลังอ่านยอดและวันที่จากสลิป…`);
    try {
      const text = await ocrLocal(slip, p => msg(`${qrTxt}<br>🔍 กำลังอ่านยอดและวันที่จากสลิป… ${p}%`));
      applyRead(parseSlipText(text), 'อ่านจากสลิป (ในเครื่อง)');
    } catch (e) { msg(`${qrTxt}<br>อ่านยอดในเครื่องไม่สำเร็จ (${esc(e.message)}) — กด "อ่านซ้ำด้วย Google" หรือกรอกเอง`); }
  };
  $b('#py-file').onchange = onSlip; $b('#py-cam').onchange = onSlip;
  const needServer = () => {
    if (!isServerMode()) { msg('การอ่านข้อความจากสลิปใช้ได้เมื่อเชื่อม Google แล้ว (ตั้งค่า → เชื่อม Google) — ตอนนี้กรอกเองได้'); return false; }
    if (!navigator.onLine) { msg('ออฟไลน์อยู่ — กรอกข้อมูลเองได้ แล้วสลิปจะอัปโหลดเมื่อมีสัญญาณ'); return false; }
    return true;
  };
  $b('#py-ocr').onclick = async () => {   // ฟรี: Google Drive OCR
    if (!needServer()) return;
    $b('#py-ocr').disabled = true; msg('🔍 กำลังอ่านข้อความจากสลิป (Google OCR)…');
    try { applyRead(parseSlipText((await api.call('ocrSlip', { dataUrl: slip })).text), 'อ่านจากสลิป (ฟรี)'); }
    catch (e) { msg('อ่านสลิปไม่สำเร็จ: ' + esc(e.message) + ' — กรอกเองได้'); }
    finally { $b('#py-ocr').disabled = false; }
  };
  $b('#py-ai')?.addEventListener('click', async () => {   // ทางเลือก: Claude (มีค่าใช้จ่าย)
    if (!needServer()) return;
    $b('#py-ai').disabled = true; msg('🤖 Claude กำลังอ่านสลิป…');
    try {
      const r = (await api.call('readSlip', { dataUrl: slip })).slip;
      if (!r.is_slip) return msg('⚠️ รูปนี้ไม่น่าจะเป็นสลิปโอนเงิน กรุณาตรวจสอบหรือกรอกเอง');
      ai = r; applyRead(r, `Claude อ่านแล้ว (${esc(r.from_name)} → ${esc(r.to_name)})`);
    } catch (e) { msg('อ่านสลิปไม่สำเร็จ: ' + esc(e.message) + ' — กรอกเองได้'); }
    finally { $b('#py-ai').disabled = false; }
  });
  $b('#py-x').onclick = closeModal;
  // ค่าเช่าเดือนแรกที่รับไว้ตอนทำสัญญา → กดนำมาตัดบิลนี้ (ไม่ตัดให้เอง)
  let fromC = null; const mi = b.kind !== 'util' && tenant?.id === b.tenantId ? M.moveInRent(tenant) : null;
  if (mi) {
    box.querySelector('form.form').insertAdjacentHTML('beforebegin', `<div class="card" style="padding:10px 12px;margin-bottom:10px;border-color:#16a34a;background:#f0fdf4"><b>💰 รับค่าเช่าเดือนแรกไว้แล้ว ฿${fmt(mi.left)}</b>${mi.wht ? ` + หัก ณ ที่จ่าย ฿${fmt(mi.wht)}` : ''}
      <div class="note">รับตอนทำสัญญา ${thDate(mi.date)} · ${esc(mi.method)} · กดเมื่อบิลนี้คือค่าเช่าเดือนแรก</div><button type="button" class="btn sm pri" id="py-fromc" style="margin-top:6px">ใช้เงินที่รับวันทำสัญญา</button></div>`);
    $b('#py-fromc').onclick = () => {
      if (slip) return toast('แนบสลิปอยู่ — ปิดหน้านี้แล้วเปิดใหม่ก่อนใช้เงินที่รับวันทำสัญญา', 4000);
      box.querySelectorAll('[data-oth]').forEach(x => { x.checked = false; }); drawWht(); fromC = mi; setMethod(mi.method);
      $b('#py-amt').value = Math.min(mi.left, Math.max(0, r2(due() - mi.wht))); amtTouched = true; $b('#py-date').value = mi.date; $b('#py-ref').value = `รับตอนทำสัญญา ${thDate(mi.date)}`;
      if (method === 'เงินสด') $b('#py-given').value = $b('#py-amt').value;
      if (mi.wht && shortBy()) { shortAns = 'wht'; box.querySelector('[name="py-sa"][value="wht"]').checked = true; $b('#py-wht').value = mi.wht; }
      calc(); renderVerify(); $b('#py-fromc').textContent = '✅ ใส่ยอดแล้ว กรุณาตรวจแล้วกดบันทึก';
    };
  }

  let busy = false;
  const commit = async print => {
    if (busy) return;
    const amt = num('#py-amt');
    if (!(amt > 0)) return $b('#py-err').textContent = 'กรุณาใส่จำนวนเงินที่รับ';
    const dueNow = due(), short = shortBy(), over = overBy(), wht = whtAmt();
    if (short && !shortAns) return $b('#py-err').textContent = `ยอดชำระไม่ครบ ขาด ฿${fmt(short)} — กรุณาระบุว่ามีหัก ณ ที่จ่ายหรือไม่`;
    if (short && shortAns === 'wht' && !(wht > 0)) return $b('#py-err').textContent = 'กรุณากรอกจำนวนเงินหัก ณ ที่จ่าย';
    if (short && wht > short) return $b('#py-err').textContent = `หัก ณ ที่จ่ายมากกว่าส่วนต่าง ฿${fmt(short)}`;
    if (over && !overAct) return $b('#py-err').textContent = `ยอดเกินมา ฿${fmt(over)} — กรุณาเลือกวิธีจัดการยอดที่เกิน`;
    if (over && overAct === 'other' && !$b('#py-oname').value.trim()) return $b('#py-err').textContent = 'กรุณาใส่ชื่อค่าใช้จ่ายอื่นๆ';
    if (extras.some(o => (Number(o.amount) || 0) && !o.name.trim())) return $b('#py-err').textContent = 'กรุณาใส่ชื่อรายการอื่นให้ครบ';
    if (method === M.DEPOSIT_METHOD && amt > depLeft) return $b('#py-err').textContent = `เงินประกันคงเหลือไม่พอ (ใช้ได้ ฿${fmt(depLeft)})`;
    if (fromC && amt > fromC.left) return $b('#py-err').textContent = `เงินที่รับวันทำสัญญาเหลือใช้ได้ ฿${fmt(fromC.left)}`;
    if (slip) checkDup();
    if (slip && dup) { showDup(); return $b('#py-err').textContent = 'สลิปนี้เคยใช้รับชำระแล้ว บันทึกซ้ำไม่ได้'; }
    if (reuse) {
      if (!(num('#py-total') > 0)) return $b('#py-err').textContent = 'กรุณากรอกยอดโอนทั้งก้อนตามสลิป';
      if (!(remain() > 0)) return $b('#py-err').textContent = `สลิปนี้ใช้ตัดบิลครบยอด ฿${fmt(num('#py-total'))} แล้ว`;
      if (amt > remain()) return $b('#py-err').textContent = `สลิปนี้เหลือใช้ได้ ฿${fmt(remain())} — จำนวนเงินที่รับมากกว่ายอดที่เหลือ`;
    }
    renderVerify();
    if (slipIssues(checks).length && !$b('#py-ack')?.checked) return $b('#py-err').textContent = 'ผลตรวจสลิปไม่ผ่าน — ตรวจสอบยอด/วันที่ หรือติ๊กยืนยันก่อนบันทึก';
    // รับรวมหลายบิล: ตรวจว่าทุกใบได้รับเงิน และไม่มีเครื่องอื่นรับชำระไปก่อนระหว่างเปิดหน้านี้
    const refund = over && overAct !== 'other', sel = picked(), sp = sel.length ? split(Math.min(amt, dueNow)) : null;
    if ((db.get('bills', b.id)?.payments || []).length !== (b.payments || []).length) return $b('#py-err').textContent = 'บิลนี้มีการรับชำระเพิ่มจากที่อื่น กรุณาปิดหน้านี้แล้วเปิดใหม่';
    const moved = sel.find(o => { const x = db.get('bills', o.b.id); return !x || x.status !== 'issued' || M.calcBill(x).balance !== o.bal; });
    if (moved) return $b('#py-err').textContent = `บิล${billLabel(moved.b)} มีการเปลี่ยนแปลง กรุณาปิดหน้านี้แล้วเปิดใหม่`;
    if (sp?.some(s => s.bad)) return $b('#py-err').textContent = `หัก ณ ที่จ่ายมากกว่ายอดบิล${billLabel(sp.find(s => s.bad).b)}`;
    const none = sp?.find(s => !(s.amount > 0));
    if (none) return $b('#py-err').textContent = `ยอดที่รับไม่พอตัดบิล${billLabel(none.b)} — เอาเครื่องหมายหน้าบิลนี้ออก`;
    if (sp && method === M.DEPOSIT_METHOD && sel.some(o => o.b.tenantId !== b.tenantId)) return $b('#py-err').textContent = 'เงินประกันแยกตามสัญญา — กรุณาหักเงินประกันทีละคลัง';
    busy = true;
    try {
    let nb = await issue(b);
    const add = [];
    if (num('#py-fine') > 0) add.push({ name: lateDays ? `ค่าปรับชำระล่าช้า (${lateDays} วัน)` : 'ค่าปรับ', qty: 1, price: num('#py-fine'), amount: num('#py-fine') });
    for (const o of extras) if (Number(o.amount)) add.push({ name: o.name.trim(), qty: 1, price: Number(o.amount), amount: Number(o.amount) });
    if (over && overAct === 'other') add.push({ name: $b('#py-oname').value.trim(), qty: 1, price: over, amount: over });
    let slipId = reuse?.uses.find(u => u.payment.slipId)?.payment.slipId || '';   // สลิปใบเดิม ใช้รูปที่เก็บไว้แล้ว
    if (slip && !slipId) {
      slipId = uid('slip-');
      await db.putPhoto({ id: slipId, dataUrl: slip, name: `สลิป-${b.room}-${b.period}-${$b('#py-date').value}.jpg`, billId: b.id, createdAt: new Date().toISOString() });
      await db.queue({ kind: 'photo', photoId: slipId, folder: 'slip' });
    }
    // amount = ยอดที่ตัดบิล · ถ้าต้องคืนยอดเกิน เก็บยอดรับจริงใน received และวิธีจัดการใน overpay
    const nos = [], newNo = x => { let n = M.nextInvoiceNo(x.period, M.receiptPrefix?.(x) || 'R'); while (nos.includes(n)) n = n.replace(/\d+$/, d => +d + 1); nos.push(n); return n; };
    const pay = { date: $b('#py-date').value, amount: refund ? dueNow : amt, method, ref: $b('#py-ref').value.trim(), slipId, slipRef, slipHash, aiRead: !!ai,
      slipRead: slipRead || null, slipCheck: checks.length ? { at: new Date().toISOString(), checks, acknowledged: !!$b('#py-ack')?.checked } : null,
      by: auth.current().email, receiptNo: newNo(b) };
    if (wht) pay.wht = wht;
    if (fromC) pay.fromContract = true;
    if (short && shortAns === 'none') pay.shortfall = short;
    // แต่ละใบเก็บยอดที่ตัดของตัวเอง และอ้างถึงกันใน combined (total = ยอดที่รับจริงทั้งก้อน)
    let restPays = [];
    if (sp) {
      const [own, ...rest] = sp, put = (p, s) => { delete p.wht; delete p.shortfall; if (s.wht) p.wht = s.wht; if (s.left > 0) p.shortfall = s.left; return p; };
      restPays = rest.map(s => ({ id: s.b.id, pay: put({ ...pay, amount: s.amount, slipCheck: null, receiptNo: newNo(s.b) }, s) }));
      put(pay, own).amount = r2(own.amount + (over && !refund ? over : 0));   // ยอดเกินที่เป็นค่าใช้จ่ายอื่น เพิ่มในใบที่เปิดอยู่
    }
    if (sp || reuse) {
      const total = reuse ? num('#py-total') : amt;
      const parts = [...(reuse?.uses || []).map(u => ({ billId: u.bill.id, room: u.bill.room, receiptNo: u.payment.receiptNo || '', amount: u.payment.amount })),
        { billId: b.id, room: b.room, receiptNo: pay.receiptNo, amount: pay.amount }, ...restPays.map(x => ({ billId: x.id, room: db.get('bills', x.id).room, receiptNo: x.pay.receiptNo, amount: x.pay.amount }))];
      for (const p of [pay, ...restPays.map(x => x.pay)]) p.combined = { total, parts };
    }
    if (refund) pay.received = amt;
    if (over) pay.overpay = { amount: over, action: overAct, name: $b('#py-oname').value.trim(), note: $b('#py-onote').value.trim() };
    const items = [...(nb.items || []), ...add], payments = [...(nb.payments || []), pay], cc = M.calcBill({ ...nb, items, payments });
    nb = await save({ ...nb, items, payments, status: cc.balance <= 0 ? 'paid' : 'issued', paidAt: cc.balance <= 0 ? pay.date : '' });
    const more = [];
    for (const x of restPays) {
      const cur = db.get('bills', x.id), ps = [...(cur.payments || []), x.pay], c2 = M.calcBill({ ...cur, payments: ps });
      more.push(await save({ ...cur, payments: ps, status: c2.balance <= 0 ? 'paid' : 'issued', paidAt: c2.balance <= 0 ? x.pay.date : '' }));
    }
    closeModal();
    if (more.length) { const l = r2([nb, ...more].reduce((a, x) => a + Math.max(0, M.calcBill(x).balance), 0)); toast(l <= 0 ? `ชำระครบทั้ง ${more.length + 1} บิลแล้ว` : `รับชำระ ${more.length + 1} บิลแล้ว — คงค้างรวม ฿${fmt(l)}`, 3500); }
    else toast(cc.balance <= 0 ? `คลัง ${b.room}${kindOf(b) ? ' ' + kindOf(b) : ''} ชำระครบแล้ว` : `รับชำระบางส่วน — คงค้าง ฿${fmt(cc.balance)}`, 3500);
    if (print) printDocs([nb, ...more], x => ({ type: 'receipt', payment: x === nb ? pay : restPays.find(y => y.id === x.id).pay }));
    done?.(nb);
    } finally { busy = false; }
  };
  $b('#py-ok').onclick = () => commit(false);
  $b('#py-print').onclick = () => commit(true);
  // รับเงินสดเต็มยอด (รวมค่าปรับ/รายการอื่นที่ใส่ไว้) → บันทึก + พิมพ์ใบเสร็จในคลิกเดียว
  $b('#py-cashfull').onclick = () => { setMethod('เงินสด'); amtTouched = false; calc(); commit(true); };
}

// ---------- รายละเอียดการชำระ: ดูการโอน/สลิป · แก้ไข · ลบ · พิมพ์ใบเสร็จ ----------
const OVER_TXT = { transfer: 'โอนเงินคืน', cash: 'คืนเป็นเงินสด', other: 'ค่าใช้จ่ายอื่นๆ ที่จ่ายเพิ่ม' };
// ตรวจสลิปย้อนหลัง: เทียบกับยอดรับจริง และหักภาษีหัก ณ ที่จ่ายออกจากยอดที่ต้องโอน
// สลิปเดียวตัดหลายบิล: เทียบยอดในสลิปกับผลรวมที่ตัดทุกบิล
const matesOf = p => slipUses({ ref: p.slipRef, hash: p.slipHash }).filter(u => u.payment.receiptNo !== p.receiptNo);
const allSpent = p => Math.round((slipSpent(p) + matesOf(p).reduce((a, u) => a + slipSpent(u.payment), 0)) * 100) / 100;
const isShared = p => !!p.combined || matesOf(p).length > 0;
// ใบเสร็จใบอื่นที่รับรวมกัน: จากสลิปเดียวกัน หรือที่บันทึกไว้ตอนรับรวม (เช่น เงินสด)
const sharedRows = p => { const m = matesOf(p); return m.length ? m.map(u => `${billLabel(u.bill)} ฿${fmt(u.payment.amount)} (${u.payment.receiptNo || '-'})`)
  : (p.combined?.parts || []).filter(x => x.receiptNo !== p.receiptNo).map(x => `คลัง ${x.room} ฿${fmt(x.amount)} (${x.receiptNo || '-'})`).concat(p.combined?.receiptNo ? [`ใบเสร็จ ${p.combined.receiptNo}`] : []); };
const slipArgs = (b, p, amount = isShared(p) ? allSpent(p) : p.received ?? p.amount) => [{ amount, date: p.date },
  { ...M.payWindow(b, p), expected: isShared(p) ? 0 : M.payWindow(b, p).balance - (Number(p.wht) || 0), handled: !!(p.wht || p.shortfall || p.overpay) }];
export function openPaymentDetail(b, done) {
  const c = M.calcBill(b), pays = b.payments || [];
  const box = openModal(`<h3>🧾 การชำระเงิน — คลัง ${b.room}${kindOf(b) ? ' · ' + kindOf(b) : ''}</h3>
    <p class="note" style="margin-top:-8px">${esc(b.tenantName)} · บิล${periodLabel(b.period)} · เลขที่ ${esc(b.invoiceNo || '-')} ·
      <span class="pill ${M.BILL_TXT[M.billState(b)][1]}">${M.BILL_TXT[M.billState(b)][0]}</span></p>
    <div class="kpis" style="margin-bottom:8px">
      <div class="card kpi"><div class="v" style="font-size:20px">฿${fmt(c.total)}</div><div class="l">ยอดบิล</div></div>
      <div class="card kpi"><div class="v" style="font-size:20px;color:var(--ok)">฿${fmt(c.paid)}</div><div class="l">ชำระแล้ว ${pays.length} ครั้ง</div></div>
      <div class="card kpi"><div class="v" style="font-size:20px;color:${c.balance > 0 ? 'var(--bad)' : 'inherit'}">฿${fmt(Math.max(0, c.balance))}</div><div class="l">คงค้าง</div></div></div>
    ${pays.map((p, i) => `<div class="card" style="margin-bottom:10px" data-p="${i}">
      <div style="display:flex;gap:14px;flex-wrap:wrap">
        <div style="flex:1;min-width:240px"><dl class="kvs">
          <dt>ใบเสร็จ</dt><dd><b>${esc(p.receiptNo || '-')}</b></dd>
          <dt>วันที่ชำระ</dt><dd>${p.date ? thDate(p.date) : '-'}</dd>
          <dt>จำนวนเงิน</dt><dd><b>฿${fmt(p.amount)}</b></dd>
          ${p.wht ? `<dt>หัก ณ ที่จ่าย</dt><dd>฿${fmt(p.wht)}</dd>` : ''}
          ${p.overpay ? `<dt>ยอดเกินมา</dt><dd style="color:var(--bad)">฿${fmt(p.overpay.amount)} — ${esc(OVER_TXT[p.overpay.action] || '')}${p.overpay.name ? ': ' + esc(p.overpay.name) : ''}${p.overpay.note ? ' · ' + esc(p.overpay.note) : ''}</dd>` : ''}
          ${isShared(p) ? `<dt>รับรวมหลายบิล</dt><dd>${p.combined?.total ? `ยอดรับทั้งก้อน ฿${fmt(p.combined.total)}<br>` : ''}ใบอื่น: ${sharedRows(p).map(esc).join('<br>') || '-'}</dd>` : ''}
          <dt>ช่องทาง</dt><dd>${METHOD_ICON[p.method] || ''} ${esc(p.method || p.note || '-')}</dd>
          <dt>เลขอ้างอิง</dt><dd>${esc(p.ref || p.slipRef || '-')}</dd>
          <dt>บันทึกโดย</dt><dd class="note">${esc(p.by || (b.legacy ? 'นำเข้าจากโปรแกรมเดิม' : '-'))}${p.aiRead ? ' · อ่านสลิปด้วย AI' : ''}${p.editedBy ? ` · แก้ไขโดย ${esc(p.editedBy)}` : ''}</dd>
          ${p.slipRead ? `<dt>ในสลิป</dt><dd>฿${fmt(p.slipRead.amount)} · ${esc(p.slipRead.date || '-')} ${esc(p.slipRead.time || '')}</dd>` : ''}</dl>
          ${p.slipCheck ? `<div style="margin-top:6px"><b style="font-size:13px">ผลตรวจสลิป</b> <span class="note">${thDate(p.slipCheck.at)}${p.slipCheck.acknowledged ? ' · ยืนยันแล้วแม้ไม่ผ่าน' : ''}</span>${verifyHtml(p.slipCheck.checks)}</div>` : ''}
          <div data-vmsg="${i}" class="note"></div></div>
        <div style="width:200px;text-align:center" data-slip="${esc(p.slipId || '')}">${p.slipId ? '<span class="note">กำลังโหลดสลิป…</span>' : '<span class="note">ไม่มีสลิป</span>'}</div>
      </div>
      <div class="acts" style="margin-top:8px">${p.slipId ? `<button class="btn sm pri" data-verify="${i}">🔍 ตรวจสลิป</button>` : ''}
        ${!isShared(p) && p.slipRead?.amount > 0 && p.slipRead.amount !== (p.received ?? p.amount) ?`<button class="btn sm" data-useslip="${i}">ใช้ยอดตามสลิป ฿${fmt(p.slipRead.amount)}</button>` : ''}
        <button class="btn sm" data-edit="${i}">✏️ แก้ไข</button><button class="btn sm" data-rc="${i}">🖨️ พิมพ์ใบเสร็จ</button>
        ${p.receiptNo ? `<button class="btn sm line" data-rcline="${i}">ส่งใบเสร็จ LINE</button> <span class="note">${RCPT_TXT[p.rcptLine] || ''}</span>` : ''}
        ${auth.can('data.delete') ? `<button class="btn sm danger" data-del="${i}">ลบรายการนี้</button>` : ''}</div>
      <div data-form="${i}"></div></div>`).join('') || '<p class="note">ยังไม่มีการชำระ</p>'}
    <div class="form-acts">${c.balance > 0 && b.status !== 'draft' ? '<button class="btn pri" id="pd-more">💰 รับชำระเพิ่ม</button>' : ''}<button class="btn" id="pd-x">ปิด</button></div>`, { wide: true });
  box.querySelector('#pd-x').onclick = closeModal;
  box.querySelector('#pd-more')?.addEventListener('click', () => openPayment(b, nb => { done?.(nb); if (nb) openPaymentDetail(nb, done); }));
  // รูปสลิป (ในเครื่อง หรือดึงจาก Google Drive)
  box.querySelectorAll('[data-slip]').forEach(async el => { if (el.dataset.slip) el.innerHTML = await photoThumb(el.dataset.slip); });
  box.querySelectorAll('[data-rc]').forEach(x => x.onclick = () => printDocs([b], { type: 'receipt', payment: pays[+x.dataset.rc] }));

  box.querySelectorAll('[data-rcline]').forEach(x => x.onclick = async () => { if (await sendReceipt(b, pays[+x.dataset.rcline])) { closeModal(); done?.(db.get('bills', b.id)); } });

  const savePays = async (payments, msg) => {
    const cc = M.calcBill({ ...b, payments }), last = [...payments].sort((a, z) => String(z.date).localeCompare(String(a.date)))[0];
    const nb = await save({ ...b, payments, status: b.status === 'draft' ? 'draft' : cc.balance <= 0 && payments.length ? 'paid' : 'issued', paidAt: cc.balance <= 0 ? last?.date || '' : '' });
    toast(msg); done?.(nb); openPaymentDetail(nb, done);
  };
  // ตรวจสลิปย้อนหลัง: อ่านรูปสลิปที่เก็บไว้ (ฟรี ในเครื่อง) → เทียบยอดที่บันทึก / ยอดที่ต้องชำระ / งวด
  box.querySelectorAll('[data-verify]').forEach(x => x.onclick = async () => {
    const i = +x.dataset.verify, p = pays[i], out = box.querySelector(`[data-vmsg="${i}"]`);
    x.disabled = true; out.textContent = '🔍 กำลังอ่านสลิป…';
    try {
      let photo = await db.getPhoto(p.slipId);
      if (!photo && isServerMode() && navigator.onLine) { const r = await api.call('getPhoto', { id: p.slipId }); photo = { id: p.slipId, dataUrl: r.dataUrl }; await db.putPhoto(photo); }
      if (!photo) throw new Error('ไม่พบรูปสลิปในเครื่อง (เชื่อม Google เพื่อดึงจาก Drive)');
      const text = await ocrLocal(photo.dataUrl, pc => { out.textContent = `🔍 กำลังอ่านสลิป… ${pc}%`; });
      const r = parseSlipText(text);
      const read = { amount: r.amount, date: r.date, time: r.time, ref: r.reference, source: 'ตรวจย้อนหลัง (ในเครื่อง)' };
      const checks = verifySlip(read, ...slipArgs(b, p));
      savePays(pays.map((q, k) => k === i ? { ...q, slipRead: read, slipCheck: { at: new Date().toISOString(), checks } } : q),
        slipIssues(checks).length ? '⛔ ตรวจสลิปแล้ว: พบรายการไม่ตรง' : '✅ ตรวจสลิปแล้ว: ผ่าน');
    } catch (e) { out.textContent = 'ตรวจสลิปไม่สำเร็จ: ' + e.message; x.disabled = false; }
  });
  box.querySelectorAll('[data-useslip]').forEach(x => x.onclick = async () => {
    const i = +x.dataset.useslip, p = pays[i];
    if (!await confirmBox(`แก้ยอดรับชำระ ${p.receiptNo || ''} จาก ฿${fmt(p.amount)} เป็น ฿${fmt(p.slipRead.amount)} ตามสลิป?`, 'แก้ยอด')) return openPaymentDetail(b, done);
    const { received, overpay, ...rest } = p;
    const np = { ...rest, amount: p.slipRead.amount, editedBy: auth.current().email, editedAt: new Date().toISOString() };
    np.slipCheck = { at: new Date().toISOString(), checks: verifySlip(p.slipRead, { amount: np.amount, date: np.date }, slipArgs(b, p)[1]) };
    savePays(pays.map((q, k) => k === i ? np : q), 'แก้ยอดตามสลิปแล้ว');
  });
  box.querySelectorAll('[data-del]').forEach(x => x.onclick = async () => {
    const p = pays[+x.dataset.del];
    if (!await confirmBox(`ลบรายการชำระ ฿${fmt(p.amount)} (${p.receiptNo || '-'}) ของคลัง ${b.room}?${isShared(p) ? ` รายการนี้รับรวมกับ ${sharedRows(p).join(', ')} ซึ่งจะไม่ถูกลบ ถ้าต้องการให้ลบที่บิลนั้นด้วย` : ''}`, 'ลบ')) return openPaymentDetail(b, done);
    savePays(pays.filter((_, i) => i !== +x.dataset.del), 'ลบรายการชำระแล้ว');
  });
  box.querySelectorAll('[data-edit]').forEach(x => x.onclick = () => {
    const i = +x.dataset.edit, p = pays[i], holder = box.querySelector(`[data-form="${i}"]`);
    if (holder.innerHTML) return holder.innerHTML = '';
    holder.innerHTML = `<form class="form" style="margin-top:10px;border-top:1px dashed var(--line);padding-top:10px" onsubmit="return false">
      <label>วันที่ชำระ</label><input data-k="date" type="date" value="${esc(p.date || '')}">
      <label>จำนวนเงิน</label><input data-k="amount" type="number" step="0.01" min="0" value="${p.amount}">
      <label>ช่องทาง</label><select data-k="method">${METHODS.map(m => `<option ${m === p.method ? 'selected' : ''}>${m}</option>`).join('')}</select>
      <label>เลขอ้างอิง / หมายเหตุ</label><input data-k="ref" value="${esc(p.ref || '')}">
      <label>สลิป</label><span><label class="btn sm" for="pd-file-${i}">📎 แนบ/เปลี่ยนสลิป</label><input id="pd-file-${i}" type="file" accept="image/*" hidden> <span class="note" data-newslip></span></span>
      <div class="full form-acts"><button class="btn" type="button" data-cancel>ยกเลิก</button><button class="btn pri" type="button" data-ok>บันทึกการแก้ไข</button></div></form>`;
    let newSlip = null;
    holder.querySelector(`#pd-file-${i}`).onchange = async e => { const f = e.target.files[0]; if (!f) return; newSlip = await compress(await fileToDataUrl(f), 1600); holder.querySelector('[data-newslip]').textContent = '✔ เลือกรูปใหม่แล้ว'; };
    holder.querySelector('[data-cancel]').onclick = () => { holder.innerHTML = ''; };
    holder.querySelector('[data-ok]').onclick = async () => {
      const v = k => holder.querySelector(`[data-k="${k}"]`).value;
      if (!(Number(v('amount')) > 0)) return toast('จำนวนเงินไม่ถูกต้อง');
      if (v('method') === M.DEPOSIT_METHOD) {
        const left = M.depositLeft(db.get('tenants', b.tenantId) || M.tenantOf(b.room), p);
        if (Number(v('amount')) > left) return toast(`เงินประกันคงเหลือไม่พอ (ใช้ได้ ฿${fmt(left)})`, 4000);
      }
      const np = { ...p, date: v('date'), amount: Number(v('amount')), method: v('method'), ref: v('ref').trim(), editedBy: auth.current().email, editedAt: new Date().toISOString() };
      if (np.amount > p.amount && !newSlip && matesOf(p).length && p.combined?.total && allSpent(p) - slipSpent(p) + np.amount > p.combined.total + 0.001) return toast(`รวมทุกบิลเกินยอดโอนในสลิป ฿${fmt(p.combined.total)}`, 4000);
      if (newSlip) delete np.combined;
      if (np.amount !== p.amount) { delete np.received; delete np.overpay; }   // แก้ยอดแล้ว ข้อมูลยอดเกินเดิมไม่ใช้อีก
      if (newSlip) {
        const hash = await imageHash(newSlip), d = findDuplicate({ hash });
        if (d && d.payment !== p) return toast(`สลิปนี้เคยใช้แล้วที่คลัง ${d.bill.room} (${d.payment.receiptNo || ''})`, 4000);
        np.slipId = uid('slip-'); np.slipHash = hash; np.slipRef = ''; np.slipRead = null; np.slipCheck = null;   // สลิปใหม่ ไม่ใช้ผลอ่านของใบเดิม
        await db.putPhoto({ id: np.slipId, dataUrl: newSlip, name: `สลิป-${b.room}-${b.period}-${np.date}.jpg`, billId: b.id, createdAt: new Date().toISOString() });
        await db.queue({ kind: 'photo', photoId: np.slipId, folder: 'slip' });
      }
      savePays(pays.map((x, k) => k === i ? np : x), 'บันทึกการแก้ไขแล้ว');
    };
  });
}

// ---------- หน้าต่างบิล: ดู / แก้ค่าบริการอื่น / รับชำระ / พิมพ์ / ส่ง LINE ----------
async function openBill(b, rerender) {
  const c = M.calcBill(b), lock = M.billState(b) === 'paid';
  const rc = lock ? [...(b.payments || [])].reverse().find(p => p.receiptNo) || null : null;   // ชำระครบแล้ว → เอกสารที่แสดง/ส่ง = ใบเสร็จรับเงินครั้งล่าสุด
  const box = openModal(`<style>${docCss()}</style>
    <div class="toolbar" style="justify-content:space-between;margin-bottom:10px"><div>
      <span class="pill ${M.BILL_TXT[M.billState(b)][1]}">${M.BILL_TXT[M.billState(b)][0]}</span>
      <span class="note">${rc ? RCPT_TXT[rc.rcptLine] || 'ยังไม่ได้ส่งใบเสร็จ' : b.lineStatus ? LINE_TXT[b.lineStatus] || '' : ''} ${M.lineLinkOf(b.room) ? '' : `· LINE ${esc(M.lineName(b.room))} ยังไม่ผูก`}</span></div>
      <select class="input" id="blang"><option value="th" ${M.langOf(b) === 'th' ? 'selected' : ''}>ภาษาไทย</option><option value="en" ${M.langOf(b) === 'en' ? 'selected' : ''}>English</option></select></div>
    <div id="bdoc" style="border:1px solid var(--line);border-radius:8px;padding:12px;max-height:46vh;overflow:auto"></div>

    <details style="margin-top:12px" ${b.items?.length ? 'open' : ''}><summary><b>ค่าบริการอื่น</b> (จำนวน × ราคา)</summary>
      <table class="tbl" id="items" style="margin-top:6px"><thead><tr><th>รายการ</th><th class="n">จำนวน</th><th class="n">ราคา/หน่วย</th><th class="n">เงิน</th><th></th></tr></thead><tbody></tbody></table>
      ${lock ? '' : '<div class="acts" style="margin-top:6px"><button class="btn sm" id="additem">+ เพิ่มรายการ</button><button class="btn sm pri" id="saveitems">บันทึกรายการ</button></div>'}</details>

    <details style="margin-top:12px" ${b.status !== 'draft' ? 'open' : ''}><summary><b>การชำระเงิน</b> · ยอด ฿${fmt(c.total)} · ชำระแล้ว ฿${fmt(c.paid)} · คงค้าง ฿${fmt(c.balance)}</summary>
      <table class="tbl" style="margin-top:6px"><thead><tr><th>วันที่</th><th class="n">จำนวน</th><th>ช่องทาง</th><th>ใบเสร็จ</th><th></th></tr></thead><tbody>
      ${(b.payments || []).map((p, i) => `<tr><td>${thDate(p.date)}</td><td class="n">${fmt(p.amount)}</td><td>${esc(p.method || p.note || '')}</td><td>${esc(p.receiptNo || '')}</td>
        <td><button class="btn sm" data-rcpt="${i}">พิมพ์ใบเสร็จ</button> ${p.receiptNo ? `<button class="btn sm line" data-rcptline="${i}">ส่งใบเสร็จ LINE</button>` : ''} <button class="btn sm" data-pdet>🔍 ดู/แก้ไข</button></td></tr>`).join('') || '<tr><td colspan="5" class="note">ยังไม่มีการชำระ</td></tr>'}
      </tbody></table>
      ${c.balance > 0 && c.ready ? `<div class="toolbar" style="margin-top:8px"><button class="btn pri" id="pay">💰 รับชำระเงิน…</button>
        <span class="note">ค่าปรับ · รายการอื่น · ชำระบางส่วน · แนบสลิป / ให้ AI อ่านสลิป</span></div>` : ''}</details>

    <div class="acts">
      ${rc ? `<button class="btn pri" data-a="rprint">🖨️ พิมพ์ใบเสร็จ</button>
      <button class="btn line" data-a="rprintline">🖨️ พิมพ์ + ส่งใบเสร็จ LINE</button>
      <button class="btn line" data-a="rline">ส่งใบเสร็จ LINE</button>
      <button class="btn" data-a="print">🖨️ พิมพ์ใบแจ้งหนี้</button>` : `<button class="btn pri" data-a="print">🖨️ พิมพ์ใบแจ้งหนี้</button>
      <button class="btn line" data-a="printline">🖨️ พิมพ์ + ส่ง LINE</button>
      <button class="btn line" data-a="line">ส่ง LINE</button>`}
      ${auth.can('data.delete') && !b._new ? '<button class="btn danger" data-a="del">ลบบิล</button>' : ''}
      <button class="btn" data-a="x" style="margin-left:auto">ปิด</button></div>`, { wide: true });

  const draw = async () => { box.querySelector('#bdoc').innerHTML = await docHtml(b, { lang: box.querySelector('#blang').value, ...(rc ? { type: 'receipt', payment: rc } : {}) }); };
  box.querySelector('#blang').onchange = async e => { b = { ...b, lang: e.target.value }; if (!b._new) b = await save(b); draw(); };
  await draw();

  // ค่าบริการอื่น
  let items = (b.items || []).map(o => ({ name: o.name || '', qty: o.qty ?? 1, price: o.price ?? o.amount ?? 0 }));
  const drawItems = () => {
    box.querySelector('#items tbody').innerHTML = items.map((o, i) => `<tr>
      <td><input data-i="${i}" data-k="name" value="${esc(o.name)}" style="width:180px;text-align:left" ${lock ? 'disabled' : ''}></td>
      <td class="n"><input data-i="${i}" data-k="qty" type="number" step="any" value="${o.qty}" style="width:60px" ${lock ? 'disabled' : ''}></td>
      <td class="n"><input data-i="${i}" data-k="price" type="number" step="any" value="${o.price}" ${lock ? 'disabled' : ''}></td>
      <td class="n">${fmt((+o.qty || 0) * (+o.price || 0))}</td><td>${lock ? '' : `<button class="btn sm" data-rm="${i}">✕</button>`}</td></tr>`).join('') || '<tr><td colspan="5" class="note">ไม่มี</td></tr>';
    box.querySelectorAll('#items input').forEach(inp => inp.onchange = () => { const o = items[+inp.dataset.i]; o[inp.dataset.k] = inp.dataset.k === 'name' ? inp.value : Number(inp.value) || 0; drawItems(); });
    box.querySelectorAll('[data-rm]').forEach(x => x.onclick = () => { items.splice(+x.dataset.rm, 1); drawItems(); });
  };
  drawItems();
  box.querySelector('#additem')?.addEventListener('click', () => { items.push({ name: '', qty: 1, price: 0 }); drawItems(); box.querySelector(`[data-i="${items.length - 1}"][data-k="name"]`).focus(); });
  box.querySelector('#saveitems')?.addEventListener('click', async () => {
    b = await save({ ...b, items: items.filter(o => o.name || o.price).map(o => ({ ...o, amount: (+o.qty || 0) * (+o.price || 0) })) });
    toast('บันทึกค่าบริการอื่นแล้ว'); rerender(); openBill(b, rerender);
  });

  // รับชำระ
  box.querySelector('#pay')?.addEventListener('click', () => openPayment(b, nb => { rerender(); if (nb) openBill(nb, rerender); }));
  box.querySelectorAll('[data-pdet]').forEach(x => x.onclick = () => openPaymentDetail(b, nb => rerender()));
  box.querySelectorAll('[data-rcpt]').forEach(x => x.onclick = () => printDocs([b], { type: 'receipt', lang: box.querySelector('#blang').value, payment: b.payments[+x.dataset.rcpt] }));
  box.querySelectorAll('[data-rcptline]').forEach(x => x.onclick = async () => { if (await sendReceipt(b, b.payments[+x.dataset.rcptline])) { closeModal(); rerender(); } });
  box.querySelectorAll('[data-delpay]').forEach(x => x.onclick = async () => {
    if (!await confirmBox('ลบรายการชำระเงินนี้?', 'ลบ')) return;
    const payments = b.payments.filter((_, i) => i !== +x.dataset.delpay);
    b = await save({ ...b, payments, status: b.status === 'draft' ? 'draft' : 'issued', paidAt: '' }); rerender(); openBill(b, rerender);
  });

  const on = (a, fn) => box.querySelector(`[data-a="${a}"]`)?.addEventListener('click', fn);
  const ready = () => { if (!M.calcBill(b).ready) { toast('ยังจดมิเตอร์ไม่ครบ'); return false; } return true; };
  const lang = () => box.querySelector('#blang').value;
  on('x', closeModal);
  on('print', async () => { if (!ready()) return; b = await issue(b); printDocs([b], { lang: lang() }); rerender(); });
  on('printline', async () => { if (!ready()) return; b = await issue(b); printDocs([b], { lang: lang() }); await sendLine([b]); closeModal(); rerender(); });
  const printRc = () => printDocs([b], { type: 'receipt', lang: lang(), payment: rc });
  on('rprint', printRc);
  on('rprintline', async () => { printRc(); if (await sendReceipt(b, rc)) { closeModal(); rerender(); } });
  on('rline', async () => { if (await sendReceipt(b, rc)) { closeModal(); rerender(); } });
  on('line', async () => { if (!ready()) return; if (await sendLine([b])) { closeModal(); rerender(); } });
  on('del', async () => { if (await confirmBox(`ลบบิลคลัง ${b.room} เดือน ${periodLabel(b.period)}?`, 'ลบบิล')) { await db.remove('bills', b.id); closeModal(); rerender(); } });
}

export default {
  id: 'billing', title: 'จดมิเตอร์ / ออกบิล', icon: '🧾',
  render(el, nav, arg) {
    if (arg?.room) { focusRoom = arg.room; const lb = db.all('bills').filter(b => b.room === arg.room).map(b => b.period).sort().pop(); if (lb) period = lb; arg.room = null; }
    const rows = rowsFor();
    const ready = rows.filter(b => M.calcBill(b).ready), drafts = ready.filter(b => b.status === 'draft');
    const issued = rows.filter(b => b.status !== 'draft');
    const sum = issued.reduce((a, b) => a + M.calcBill(b).total, 0), paid = issued.filter(b => ['paid', 'internal'].includes(M.billState(b)));
    const opts = [...new Set([shiftPeriod(periodOf(), 1), periodOf(), period, ...M.periods().slice(0, 24)])].sort().reverse();

    el.innerHTML = `
    <div class="top"><h2>จดมิเตอร์ / ออกบิล</h2>
      <div class="toolbar">
        <label class="note">บิลเดือน</label><select class="input" id="per">${opts.map(p => `<option value="${p}" ${p === period ? 'selected' : ''}>${periodLabel(p)}</option>`).join('')}</select>
        <label class="note">วันที่จดมิเตอร์</label><input class="input" type="date" id="mdate" value="${meterDate}">
      </div></div>
    <div class="toolbar" style="margin-bottom:12px">
      <button class="btn pri" id="issue" ${drafts.length ? '' : 'disabled'}>ออกใบแจ้งหนี้ ${drafts.length} คลัง</button>
      <button class="btn" id="printall" ${issued.length ? '' : 'disabled'}>🖨️ พิมพ์ใบแจ้งหนี้ทั้งหมด</button>
      <button class="btn" id="incsum" ${issued.length ? '' : 'disabled'}>🖨️ พิมพ์สรุปรายได้</button>
      <button class="btn line" id="lineall" ${issued.length || drafts.length ? '' : 'disabled'}>🖨️ พิมพ์ + ส่ง LINE ทุกคลัง</button>
      <button class="btn" id="form">📋 แบบฟอร์มจดมิเตอร์</button></div>
    <div class="kpis">
      <div class="card kpi"><div class="v">${ready.length}/${rows.length}</div><div class="l">จดมิเตอร์แล้ว</div></div>
      <div class="card kpi"><div class="v">${issued.length}</div><div class="l">ออกบิลแล้ว</div></div>
      <div class="card kpi"><div class="v">฿${fmt0(sum)}</div><div class="l">ยอดเรียกเก็บ</div></div>
      <div class="card kpi"><div class="v">${paid.length}/${issued.length}</div><div class="l">ชำระครบแล้ว</div></div>
    </div>
    <p class="note">บิล${periodLabel(period)} = ค่าเช่า${periodLabel(period, true)} + น้ำไฟที่จดปลาย${periodLabel(shiftPeriod(period, -1), true)} · ครบกำหนดชำระ ${thDate(M.dueDate(period))} ·
      ${M.rates().minOn ? `ขั้นต่ำ น้ำ ${M.minUnits('w')} หน่วย ไฟ ${M.minUnits('e')} หน่วย (× อัตราตามสัญญา)` : 'ไม่มีขั้นต่ำ'} · กด Enter ไปคลังถัดไป · แถวสีเหลือง = หน่วยผิดปกติ</p>
    <div class="scroll"><table class="tbl"><thead><tr>
      <th>คลัง</th><th>ผู้เช่า</th><th class="n">น้ำ เดิม</th><th class="n">น้ำ ใหม่</th><th class="n">หน่วย</th><th class="n">ไฟ เดิม</th><th class="n">ไฟ ใหม่</th><th class="n">หน่วย</th>
      <th class="n">ค่าเช่า</th><th class="n">อื่นๆ</th><th class="n">รวม</th><th>เลขที่</th><th>สถานะ</th><th></th></tr></thead><tbody>
    ${rows.map(b => { const c = M.calcBill(b), s = M.billState(b), lock = s === 'paid';
      const other = (b.fridge || 0) + (b.parking || 0) + c.other + (b.phone || 0);
      const mxW = (b.mx || []).filter(m => m.k === 'w'), mxE = (b.mx || []).filter(m => m.k === 'e'), multi = mxW.length || mxE.length;
      const inp = (k, v, cur, title = '') => `<input data-k="${k}" value="${v ?? ''}" inputmode="numeric" ${lock ? 'disabled' : ''} ${cur ? 'class="cur"' : `title="${title || 'เลขเดิม (แก้ได้)'}"`}>`;
      const mxCells = m => `<td class="n">${inp(`mx:${m.k}:${m.i}:prev`, m.prev)}</td><td class="n">${inp(`mx:${m.k}:${m.i}:cur`, m.cur, true)}</td><td class="n note" data-mu="${m.k}:${m.i}">${m.cur != null && m.prev != null ? m.cur - m.prev : '-'}</td>`;
      // มิเตอร์เพิ่มของคลังเดียวกันแสดงเป็นแถวย่อยใต้คลัง · ช่อง "หน่วย" ของแถวหลัก = รวมทุกมิเตอร์
      const subs = Array.from({ length: Math.max(mxW.length, mxE.length) }, (_, i) => {
        const w = mxW[i], e = mxE[i];
        return `<tr class="mx-sub" data-r="${b.room}"><td></td><td class="note">↳ ${esc([w?.name, e?.name].filter(Boolean).join(' / '))}</td>
          ${w ? mxCells(w) : '<td></td><td></td><td></td>'}${e ? mxCells(e) : '<td></td><td></td><td></td>'}<td colspan="6"></td></tr>`;
      }).join('');
      const nm0 = k => multi && (k === 'w' ? mxW : mxE).length ? `<div class="note" style="font-size:11px">${esc((db.get('tenants', b.tenantId)?.meters?.[k] || [])[0] || '')}</div>` : '';
      return `<tr data-room="${b.room}" data-r="${b.room}" class="${odd(b) ? 'warnrow' : ''}" ${b.room === focusRoom ? 'style="outline:2px solid var(--brand)"' : ''}>
      <td><b>${b.room}</b></td><td>${esc(b.tenantName)}</td>
      ${b.noW ? `<td class="n" colspan="3"><span class="pill idle" title="ผู้เช่าชำระค่าน้ำกับการประปาเอง (ตั้งในสัญญาเช่า)">💧 ขอน้ำประปาเอง</span><span data-wu hidden></span></td>`
        : `<td class="n">${inp('wPrev', b.wPrev)}${nm0('w')}</td>
      <td class="n">${inp('wCur', b.wCur, true)}</td><td class="n" data-wu>${c.wu ?? '-'}${mxW.length ? '<div class="note" style="font-size:11px">รวม</div>' : ''}</td>`}
      ${b.selfE ? `<td class="n" colspan="3"><span class="pill idle" title="ผู้เช่าชำระค่าไฟกับการไฟฟ้าเอง (ตั้งในสัญญาเช่า)">⚡ ขอไฟฟ้าเอง</span><span data-eu hidden></span></td>`
        : `<td class="n">${inp('ePrev', b.ePrev)}${nm0('e')}</td>
      <td class="n">${inp('eCur', b.eCur, true)}</td><td class="n" data-eu>${c.eu ?? '-'}${mxE.length ? '<div class="note" style="font-size:11px">รวม</div>' : ''}</td>`}
      <td class="n">${fmt0(b.rent)}</td><td class="n" title="ตู้เย็น ${b.fridge || 0} · จอดรถ ${b.parking || 0} · อื่น ${c.other}">${other ? fmt0(other) : '-'}</td>
      <td class="n" data-tot><b>${c.ready ? fmt(c.total) : '-'}</b></td><td>${esc(b.invoiceNo || '')}</td>
      <td>${['due', 'late', 'partial'].includes(s) ? `<button class="pill ${M.BILL_TXT[s][1]} pay-btn" data-pay title="กดเพื่อรับชำระเงิน">${M.BILL_TXT[s][0]} 💰</button>`
        : s === 'paid' ? (hasSlipIssue(b) ? `<button class="pill bad pay-btn" data-pdetail title="ผลตรวจสลิปไม่ผ่าน">ชำระแล้ว ⚠️ ตรวจสลิป</button>`
          : `<button class="pill ok pay-btn" data-pdetail title="ดูรายละเอียดการโอน / แก้ไข">ชำระแล้ว 🔍</button>`) : `<span class="pill ${M.BILL_TXT[s][1]}">${M.BILL_TXT[s][0]}</span>`} ${b.lineStatus === 'sent' ? '💬' : b.lineStatus === 'queued' ? '⏳' : ''}</td>
      <td><button class="btn sm" data-open>ดูบิล</button></td></tr>${subs}`; }).join('')}
    </tbody></table></div>`;

    const re = () => this.render(el, nav);
    el.querySelector('#per').onchange = e => { period = e.target.value; focusRoom = null; re(); };
    el.querySelector('#mdate').onchange = e => { meterDate = e.target.value; };
    // ใส่ค่าจากช่องลงบิล: data-k = ชื่อช่อง หรือ mx:<w|e>:<ลำดับ>:<prev|cur> สำหรับมิเตอร์เพิ่ม
    const setK = (b, k, v) => {
      if (!k.startsWith('mx:')) { b[k] = v; return; }
      const [, mk, mi, f] = k.split(':');
      b.mx = (b.mx || []).map(m => m.k === mk && m.i === +mi ? { ...m, [f]: v } : m);
    };
    const subUnit = (room, m) => [...el.querySelectorAll('tr.mx-sub')].filter(x => x.dataset.r === room).map(x => x.querySelector(`[data-mu="${m.k}:${m.i}"]`)).find(Boolean);
    el.querySelectorAll('tr[data-room]').forEach(tr => {
      const room = tr.dataset.room;
      const cur = () => billFor(db.get('rooms', room));
      const ins = [...el.querySelectorAll('tr[data-r]')].filter(x => x.dataset.r === room).flatMap(x => [...x.querySelectorAll('input')]);
      ins.forEach(inp => {
        inp.oninput = () => {   // คำนวณสดในแถว (รวมแถวย่อยมิเตอร์เพิ่ม)
          const b = { ...cur() }; ins.forEach(i => setK(b, i.dataset.k, i.value === '' ? null : Number(i.value)));
          const c = M.calcBill(b), unit = (k, u) => tr.querySelector(`[data-${k}u]`).firstChild && (tr.querySelector(`[data-${k}u]`).firstChild.textContent = u ?? '-');
          unit('w', c.wu); unit('e', c.eu);
          for (const m of b.mx || []) { const o = subUnit(room, m); if (o) o.textContent = m.cur != null && m.prev != null ? m.cur - m.prev : '-'; }
          tr.querySelector('[data-tot]').innerHTML = `<b>${c.ready ? fmt(c.total) : '-'}</b>`; tr.classList.toggle('warnrow', odd(b));
        };
        inp.onchange = async () => { const b = cur(); setK(b, inp.dataset.k, inp.value === '' ? null : Number(inp.value)); if (inp.classList.contains('cur')) b.meterDate = meterDate; await save(b); };
        inp.onkeydown = e => { if (e.key !== 'Enter') return; e.preventDefault();
          const all = [...el.querySelectorAll('input.cur:not(:disabled)')], i = all.indexOf(inp); (all[i + 1] || inp).focus(); all[i + 1]?.select(); };
      });
      tr.querySelector('[data-open]').onclick = async () => { await new Promise(r => setTimeout(r, 0)); openBill(cur(), re); };
      tr.querySelector('[data-pay]')?.addEventListener('click', () => openPayment(cur(), re));
      tr.querySelector('[data-pdetail]')?.addEventListener('click', () => openPaymentDetail(cur(), re));
    });
    el.querySelector('#issue').onclick = async () => {
      if (!await confirmBox(`ออกใบแจ้งหนี้ ${drafts.length} คลัง ประจำเดือน ${periodLabel(period)}?`, 'ออกบิล')) return;
      for (const b of rowsFor().filter(b => b.status === 'draft' && M.calcBill(b).ready)) await issue(b);
      toast(`ออกใบแจ้งหนี้ ${drafts.length} คลังแล้ว`); re();
    };
    el.querySelector('#printall').onclick = () => printDocs(rowsFor().filter(b => b.status !== 'draft'), b => ({ lang: M.langOf(b) }));
    el.querySelector('#incsum').onclick = () => printIncomeSummary(period);
    el.querySelector('#lineall').onclick = async () => {
      if (!isServerMode()) return toast('ต้องเชื่อม Google และตั้งค่า LINE OA ก่อน (เมนูตั้งค่า)', 4000);
      const list = rowsFor().filter(b => M.calcBill(b).ready && !isCommon(b.room) && M.billState(b) !== 'paid');
      if (!list.length) return toast('ไม่มีบิลที่พร้อมส่ง');
      if (!await confirmBox(`พิมพ์และส่งบิล ${list.length} คลังเข้า LINE OA?`, 'พิมพ์ + ส่ง')) return;
      const issuedList = []; for (const b of list) issuedList.push(await issue(b));
      printDocs(issuedList, b => ({ lang: M.langOf(b) })); await sendLine(issuedList); re();
    };
    el.querySelector('#form').onclick = () => printMeterForm(rows);
  },
};

// แบบฟอร์มจดมิเตอร์ (พิมพ์ไปเดินจด)
function printMeterForm(rows) {
  const p = M.property();
  printInFrame(`<div class="page" style="font-family:'IBM Plex Sans Thai',sans-serif">
    <h3 style="margin:0">${esc(p.name)} — แบบฟอร์มจดมิเตอร์น้ำ-ไฟ</h3><p>สำหรับบิลเดือน ${periodLabel(period)} · วันที่จด ....................... ผู้จด .......................</p>
    <table class="rep" style="font-size:13px"><thead><tr><th>คลัง</th><th>ผู้เช่า</th><th>น้ำ เดิม</th><th style="width:110px">น้ำ ใหม่</th><th>ไฟ เดิม</th><th style="width:110px">ไฟ ใหม่</th><th>หมายเหตุ</th></tr></thead><tbody>
    ${rows.map(b => { const mxW = (b.mx || []).filter(m => m.k === 'w'), mxE = (b.mx || []).filter(m => m.k === 'e'), nm = db.get('tenants', b.tenantId)?.meters || {};
      return `<tr style="height:30px"><td>${b.room}</td><td>${esc(b.tenantName)}${mxW.length || mxE.length ? ` <small>(${esc([b.noW ? '' : nm.w?.[0], b.selfE ? '' : nm.e?.[0]].filter(Boolean).join(' / '))})</small>` : ''}</td>${b.noW ? '<td colspan="2">ขอน้ำประปาเอง</td>' : `<td>${b.wPrev ?? ''}</td><td></td>`}${b.selfE ? '<td colspan="2">ขอไฟฟ้าเอง</td>' : `<td>${b.ePrev ?? ''}</td><td></td>`}<td></td></tr>`
        + Array.from({ length: Math.max(mxW.length, mxE.length) }, (_, i) => `<tr style="height:30px"><td></td><td>↳ ${esc([mxW[i]?.name, mxE[i]?.name].filter(Boolean).join(' / '))}</td><td>${mxW[i]?.prev ?? ''}</td><td></td><td>${mxE[i]?.prev ?? ''}</td><td></td><td></td></tr>`).join(''); }).join('')}
    </tbody></table></div>`);
}
