// อ่านสลิปโอนเงินแบบฟรี
//  1) QR บนสลิป (มาตรฐานตรวจสอบสลิปของธนาคารไทย) → รหัสธนาคารผู้โอน + เลขอ้างอิงรายการ — ทำในเครื่อง ใช้ได้ตอน offline
//  2) ข้อความจาก OCR (Google Drive ผ่าน Apps Script) → ยอดเงิน วันที่ เวลา เลขอ้างอิง
//  3) กันสลิปซ้ำ: เทียบเลขอ้างอิงและลายนิ้วมือของรูปกับการรับชำระที่บันทึกไว้แล้ว
// หมายเหตุ: QR บนสลิปไม่มียอดเงิน — ยอดมาจาก OCR หรือกรอกเอง
import * as db from './db.js';

export const BANKS = { '002': 'กรุงเทพ', '004': 'กสิกรไทย', '006': 'กรุงไทย', '011': 'ทหารไทยธนชาต', '014': 'ไทยพาณิชย์', '022': 'ซีไอเอ็มบี', '024': 'ยูโอบี',
  '025': 'กรุงศรีอยุธยา', '030': 'ออมสิน', '033': 'อาคารสงเคราะห์', '034': 'ธ.ก.ส.', '066': 'อิสลาม', '067': 'ทิสโก้', '069': 'เกียรตินาคินภัทร', '073': 'แลนด์ แอนด์ เฮ้าส์' };

// ---------- QR ----------
function tlv(s) {   // แยกข้อมูลรูปแบบ [รหัส 2 หลัก][ความยาว 2 หลัก][ค่า]
  const out = {}; let i = 0;
  while (i + 4 <= s.length) { const id = s.slice(i, i + 2), n = +s.slice(i + 2, i + 4); if (isNaN(n)) break; out[id] = s.slice(i + 4, i + 4 + n); i += 4 + n; }
  return out;
}
export function parseSlipQR(payload) {
  const top = tlv(String(payload || '').trim()), api = top['00'] && tlv(top['00']);
  if (!api || !api['02'] || top['51'] !== 'TH') return null;   // ไม่ใช่ QR ของสลิป (เช่นเป็น QR พร้อมเพย์สำหรับจ่ายเงิน)
  return { bankCode: api['01'] || '', bank: BANKS[api['01']] || (api['01'] ? 'ธนาคารรหัส ' + api['01'] : ''), ref: api['02'] };
}

let jsQRLoading;
const loadJsQR = () => jsQRLoading ||= new Promise((res, rej) => {
  if (window.jsQR) return res(window.jsQR);
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
  s.onload = () => res(window.jsQR); s.onerror = () => { jsQRLoading = null; rej(new Error('โหลดตัวอ่าน QR ไม่ได้')); };
  document.head.appendChild(s);
});
// คืนข้อความใน QR หรือ '' ถ้าไม่พบ
export async function decodeQR(dataUrl) {
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl; });
  if ('BarcodeDetector' in window) {
    try { const r = await new window.BarcodeDetector({ formats: ['qr_code'] }).detect(img); if (r[0]) return r[0].rawValue; } catch {}
  }
  const jsQR = await loadJsQR();
  for (const max of [1200, 800, 1600]) {   // ลองหลายขนาด เพิ่มโอกาสอ่านเจอ
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const g = c.getContext('2d'); g.drawImage(img, 0, 0, c.width, c.height);
    const r = jsQR(g.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: 'attemptBoth' });
    if (r?.data) return r.data;
  }
  return '';
}

// ---------- ข้อความ OCR ----------
const TH_MON = { 'ม.ค': 1, 'ก.พ': 2, 'มี.ค': 3, 'เม.ย': 4, 'พ.ค': 5, 'มิ.ย': 6, 'ก.ค': 7, 'ส.ค': 8, 'ก.ย': 9, 'ต.ค': 10, 'พ.ย': 11, 'ธ.ค': 12,
  'มกราคม': 1, 'กุมภาพันธ์': 2, 'มีนาคม': 3, 'เมษายน': 4, 'พฤษภาคม': 5, 'มิถุนายน': 6, 'กรกฎาคม': 7, 'สิงหาคม': 8, 'กันยายน': 9, 'ตุลาคม': 10, 'พฤศจิกายน': 11, 'ธันวาคม': 12 };
const EN_MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const toYear = y => { y = +y; if (y < 100) y += y > 50 ? 2500 : 2000; if (y > 2400) y -= 543; return y; };   // 69 → 2569 → 2026
const iso = (y, m, d) => `${toYear(y)}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const money = s => Number(String(s).replace(/,/g, ''));

// เดือนย่อแบบทนต่อ OCR: พยัญชนะต้น + พยัญชนะท้าย (OCR มักใส่จุด/วรรณยุกต์ผิด เช่น "ต.ุค,")
const ABBR = { 'มค': 1, 'กพ': 2, 'มีค': 3, 'เมย': 4, 'พค': 5, 'มิย': 6, 'กค': 7, 'สค': 8, 'กย': 9, 'ตค': 10, 'พย': 11, 'ธค': 12 };
export function parseSlipText(raw) {
  const t = String(raw || '').replace(/ /g, ' ').replace(/ํา/g, 'ำ').replace(/[ \t]+/g, ' ').replace(/(\d),\s+(\d{3})/g, '$1,$2');
  const r = { amount: 0, date: '', time: '', reference: '' };

  // ยอดเงิน: หลังคำว่า จำนวน/จำนวนเงิน/Amount หรือ ตัวเลขที่ตามด้วย บาท/THB
  const am = t.match(/(?:จำนวน(?:เงิน)?|ยอด(?:เงิน|โอน)?|amount)\s*[:：]?\s*(?:฿|THB)?\s*([\d,]+\.\d{2})/i)
    || t.match(/([\d,]+\.\d{2})\s*(?:บาท|THB|฿)/i) || t.match(/(?:฿|THB)\s*([\d,]+\.\d{2})/i);
  if (am) r.amount = money(am[1]);
  else {   // ไม่มีคำกำกับยอด: ใช้ได้เฉพาะเมื่อมีตัวเลขเงินค่าเดียว ถ้ามีหลายค่าห้ามเดา ให้ผู้ใช้กรอกเอง
    const all = new Set([...t.matchAll(/(?<![\d.,])\d[\d,]*\.\d{2}(?!\d)/g)].map(x => money(x[0])).filter(x => x > 0));
    if (all.size === 1) r.amount = [...all][0];
  }

  // วันที่: 21 ต.ค. 69 / 21 ตุลาคม 2569 / 21/10/2569 / 21 Oct 2026
  let d = t.match(/(\d{1,2})\s*(ม\.ค|ก\.พ|มี\.ค|เม\.ย|พ\.ค|มิ\.ย|ก\.ค|ส\.ค|ก\.ย|ต\.ค|พ\.ย|ธ\.ค)\.?\s*(\d{2,4})/)
    || t.match(/(\d{1,2})\s*(มกราคม|กุมภาพันธ์|มีนาคม|เมษายน|พฤษภาคม|มิถุนายน|กรกฎาคม|สิงหาคม|กันยายน|ตุลาคม|พฤศจิกายน|ธันวาคม)\s*(\d{2,4})/);
  if (d) r.date = iso(d[3], TH_MON[d[2]], d[1]);
  else if ((d = t.replace(/[ุู็-์]/g, '').match(/(\d{1,2})\s*(มี|มิ|เม|[มกพสตธ])[.,\s]{0,3}([คพย])[.,]{0,2}\s*(\d{2,4})/)) && ABBR[d[2] + d[3]])
    r.date = iso(d[4], ABBR[d[2] + d[3]], d[1]);
  else if ((d = t.match(/(\d{1,2})\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s*(\d{2,4})/i))) r.date = iso(d[3], EN_MON[d[2].toLowerCase()], d[1]);
  else if ((d = t.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/))) r.date = iso(d[3], d[2], d[1]);

  const tm = t.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)(?:[:.][0-5]\d)?\s*(?:น\.?)?/);
  if (tm) r.time = `${tm[1].padStart(2, '0')}:${tm[2]}`;

  const ref = t.match(/(?:เลขที่รายการ|รหัสอ้างอิง|เลขอ้างอิง|หมายเลขอ้างอิง|รหัสรายการ|Ref(?:erence)?(?:\s*No\.?)?|Transaction\s*(?:ID|No\.?))\s*[:：]?\s*([A-Za-z0-9]{8,})/i);
  if (ref) r.reference = ref[1];
  return r;
}

// ---------- OCR ในเครื่อง (ฟรี, Tesseract.js) — โหลดครั้งแรกจากอินเทอร์เน็ต แล้วใช้ offline ได้ ----------
let tessWorker;
export const loadTesseract = () => new Promise((res, rej) => {
  if (window.Tesseract) return res(window.Tesseract);
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  s.onload = () => res(window.Tesseract); s.onerror = () => rej(new Error('โหลดตัวอ่านข้อความไม่ได้ (ต้องต่ออินเทอร์เน็ตครั้งแรก)'));
  document.head.appendChild(s);
});
export const ocrLocal = async (dataUrl, onProgress) => (await ocrLocalData(dataUrl, onProgress)).text;
// { text, words: [{ text, confidence }] }
export async function ocrLocalData(dataUrl, onProgress) {
  const T = await loadTesseract();
  if (!tessWorker) tessWorker = T.createWorker('tha+eng', 1, { logger: m => m.status === 'recognizing text' && onProgress?.(Math.round(m.progress * 100)) });
  const w = await tessWorker;
  return (await w.recognize(dataUrl)).data;
}

// อ่านยอดแบบเข้มงวด: ใช้ได้เฉพาะเมื่อเหลือยอดเดียว (ไม่นับค่าธรรมเนียม/ยอดคงเหลือ) · มีหลายยอด = ไม่รู้ → 0 ให้ผู้ใช้กรอกเอง
export function strictAmount(raw) {
  const t = String(raw || '').replace(/ํา/g, 'ำ').replace(/[ \t\u00a0]+/g, ' ').replace(/(\d),\s+(\d{3})/g, '$1,$2')
    .replace(/(?:ค่าธรรมเนียม|fee|คงเหลือ|balance)[^\d\n]*\n?[^\d\n]*[\d,]+\.\d{2}/gi, ' ');
  const v = new Set([...t.matchAll(/(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?![\d.,]*\d)/g)].map(m => money(m[0])).filter(x => x > 0));
  return v.size === 1 ? [...v][0] : 0;
}
// ชื่อบัญชีผู้รับโอนตามสลิป — ไม่แน่ใจคืน '' ให้ผู้ใช้อ่านเอง ห้ามเดา
// ใช้ได้เมื่อ 1) ชื่อตรงกับชื่อบริษัทผู้ให้เช่า หรือ 2) อยู่ถัดจากคำว่า "ไปยัง" และแยกจากชื่อผู้โอนได้ชัดเจน (เฉพาะอ่านด้วย Google)
const nameCore = s => String(s || '').replace(/บริษัท|บจก\.?|บมจ\.?|จำกัด|มหาชน|[\s.()]/g, '').toLowerCase();
export const samePayee = (a, b) => nameCore(a).length > 2 && nameCore(a) === nameCore(b);
export function payeeOf(raw, lessor = '', sureText = true) {
  const TO = /^(?:ไปยัง|ไปที่|ถึง|to)(?![a-z])\s*[:：]?\s*/i, FROM = /^(?:จาก|from)(?![a-z])\s*[:：]?\s*/i;
  const L = String(raw || '').replace(/ํา/g, 'ำ').split('\n').map(s => s.replace(/[ \t\u00a0]+/g, ' ').trim()).filter(Boolean);
  const ok = s => /^(?:บริษัท|บจก|บมจ|หจก|ห้างหุ้นส่วน|ร้าน|นาย|นาง|น\. ?ส\.|คุณ|mr|mrs|miss|ms)[\s.]*\S/i.test(s || '') && s.length <= 80 && !/\d{3}|…|\.\.$/.test(s);
  const same = new Set(L.map(s => s.replace(TO, '')).filter(s => ok(s) && samePayee(s, lessor)));
  if (same.size) return same.size === 1 ? [...same][0] : '';
  if (!sureText) return '';
  const after = re => { const at = L.flatMap((s, i) => re.test(s) ? [i] : []); if (at.length !== 1) return null; const s = L[at[0]].replace(re, '') || L[at[0] + 1]; return ok(s) ? s : null; };
  const to = after(TO), from = after(FROM);
  return to && from && to !== from ? to : '';
}
// { amount, date, reference, payee, via } — ค่าที่ไม่แน่ใจจะเป็น 0 / '' เสมอ · google = ฟังก์ชันอ่านข้อความด้วย Google (ถ้าเชื่อมอยู่)
export async function readSlipStrict(dataUrl, { google, onMsg, lessor } = {}) {
  let text = '', words = null, via = '';
  if (google) { onMsg?.('🔍 กำลังอ่านสลิปด้วย Google…'); try { text = await google(dataUrl); via = ' Google'; } catch {} }
  if (!via) { const d = await ocrLocalData(dataUrl, p => onMsg?.(`🔍 กำลังอ่านสลิป… ${p}%`)); text = d.text; words = d.words || []; via = 'ตัวอ่านในเครื่อง'; }
  const r = parseSlipText(text), out = { amount: strictAmount(text), date: '', reference: words ? '' : r.reference, payee: payeeOf(text, lessor, !words), via };
  const d = new Date(r.date + 'T00:00:00'), [y, m, dd] = r.date.split('-').map(Number);
  if (r.date && y > 2000 && d.getMonth() + 1 === m && d.getDate() === dd) out.date = r.date;
  if (words) {   // ตัวอ่านในเครื่อง: ตัวเลขต้องมาจากคำที่มั่นใจสูงเท่านั้น
    const sure = f => { const l = words.filter(w => f(w.text)); return l.length > 0 && l.every(w => w.confidence >= 85); };
    if (out.amount && !sure(x => { const k = x.match(/\d[\d,]*\.\d{2}/); return k && money(k[0]) === out.amount; })) out.amount = 0;
    if (out.date && !(sure(x => new RegExp(`(^|\\D)0?${dd}(\\D|$)`).test(x)) && sure(x => new RegExp(`(${y + 543}|${y}|(^|\\D)(${(y + 543) % 100}|${y % 100}))(\\D|$)`).test(x)))) out.date = '';
  }
  return out;
}

// ---------- ตรวจสลิปเทียบกับบิล ----------
// read: { amount, date } จากสลิป · pay: { amount, date } ที่จะบันทึก · window: model.payWindow() (+ expected = ยอดที่ต้องชำระ)
// คืนรายการผลตรวจ [{ level: ok|warn|bad, key, text }] — bad = ต้องยืนยันก่อนบันทึก
export function verifySlip(read, pay, window) {
  const out = [], f = n => (Number(n) || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 });
  if (read.amount > 0) {
    const diff = Math.round((pay.amount - read.amount) * 100) / 100;
    out.push(diff === 0 ? { level: 'ok', key: 'amount', text: `ยอดในสลิป ฿${f(read.amount)} ตรงกับยอดที่บันทึก` }
      : { level: 'bad', key: 'amount', text: `ยอดในสลิป ฿${f(read.amount)} ไม่ตรงกับยอดที่บันทึก ฿${f(pay.amount)} (ต่าง ฿${f(Math.abs(diff))})` });
    const exp = window.expected ?? window.balance, d2 = Math.round((read.amount - exp) * 100) / 100;
    if (exp > 0) out.push(d2 === 0 ? { level: 'ok', key: 'due', text: `ยอดในสลิปตรงกับยอดที่ต้องชำระ ฿${f(exp)}` }
      : { level: window.handled ? 'warn' : 'bad', key: 'due', text: `ยอดในสลิป ฿${f(read.amount)} ไม่ตรงกับยอดที่ต้องชำระ ฿${f(exp)} — ${d2 < 0 ? 'ชำระไม่ครบ' : 'โอนเกินมา'} ฿${f(Math.abs(d2))}${window.handled ? ' (ระบุวิธีจัดการแล้ว)' : ''}` });
  } else out.push({ level: 'warn', key: 'amount', text: 'อ่านยอดจากสลิปไม่ได้ — กรุณาตรวจด้วยตา' });

  if (read.date) {
    if (pay.date && read.date !== pay.date) out.push({ level: 'warn', key: 'paydate', text: `วันที่ในสลิป ${read.date} ไม่ตรงกับวันที่ชำระที่บันทึก ${pay.date}` });
    if (read.date < window.start) out.push({ level: 'bad', key: 'period', text: `โอนก่อนรอบบิลนี้ (${read.date} ก่อน ${window.start}) — อาจเป็นสลิปของงวดก่อน` });
    else if (read.date > window.late) out.push({ level: 'bad', key: 'period', text: `โอนหลังครบกำหนดนานเกินไป (${read.date}) — อาจเป็นสลิปของงวดอื่น` });
    else if (read.date > window.due) {
      const days = Math.round((new Date(read.date) - new Date(window.due)) / 864e5);
      out.push({ level: 'warn', key: 'period', text: `อยู่ในงวดนี้ แต่ชำระหลังกำหนด ${days} วัน (ครบกำหนด ${window.due})` });
    } else out.push({ level: 'ok', key: 'period', text: `วันที่โอน ${read.date} อยู่ในงวดและไม่เกินกำหนดชำระ` });
  } else out.push({ level: 'warn', key: 'period', text: 'อ่านวันที่จากสลิปไม่ได้ — กรุณาตรวจด้วยตา' });
  return out;
}
export const slipIssues = checks => (checks || []).filter(c => c.level === 'bad');

// ---------- กันสลิปซ้ำ ----------
export async function imageHash(dataUrl) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(dataUrl));
  return [...new Uint8Array(b)].slice(0, 16).map(x => x.toString(16).padStart(2, '0')).join('');
}
// รายการชำระทั้งหมดที่ใช้สลิปเดียวกัน (เลขอ้างอิงหรือรูปเดียวกัน) — ค้นทุกเฟส ไม่ขึ้นกับมุมมองที่เลือก
export function slipUses({ ref, hash }) {
  const norm = s => String(s || '').replace(/\s+/g, '').toUpperCase(), out = [];
  for (const b of db.all('bills', { full: true })) for (const p of b.payments || []) {
    if ((ref && norm(p.slipRef) === norm(ref)) || (hash && p.slipHash === hash)) out.push({ bill: b, payment: p });
  }
  return out;
}
// สลิปที่แนบไว้เป็นเงินจอง / เงิน ณ วันทำสัญญา ในสัญญาเช่า
export function contractSlipUses({ ref, hash }) {
  const norm = s => String(s || '').replace(/\s+/g, '').toUpperCase(), out = [];
  for (const t of db.all('tenants')) for (const e of [...(t.contract?.pays?.book || []), ...(t.contract?.pays?.sign || [])])
    if ((ref && norm(e.slipRef) === norm(ref)) || (hash && e.slipHash === hash)) out.push({ tenant: t, entry: e });
  return out;
}
export const findDuplicate = q => slipUses(q)[0] || null;
// เงินในสลิปที่รายการนี้ใช้ไป (รวมส่วนที่โอนเกินและต้องคืน)
export const slipSpent = p => (Number(p.amount) || 0) + (p.overpay && p.overpay.action !== 'other' ? Number(p.overpay.amount) || 0 : 0);
// บิลสองใบเป็นของผู้เช่ารายเดียวกันหรือไม่: ผู้เช่าคนเดียวกัน หรือชื่อตรงกันและเลขประจำตัวไม่ขัดกัน (1 รายเช่าหลายคลัง = หลายสัญญา)
export function sameCustomer(a, b) {
  if (a.tenantId && a.tenantId === b.tenantId) return true;
  const nm = x => String(x.tenantName || '').replace(/บริษัท|บจก\.?|จำกัด|[\s.()]/g, '').toLowerCase();
  const id = x => String(db.get('tenants', x.tenantId)?.idNo || '').replace(/\D/g, '');
  return !!a.tenantId && !!b.tenantId && nm(a).length > 2 && nm(a) === nm(b) && !(id(a) && id(b) && id(a) !== id(b));
}
