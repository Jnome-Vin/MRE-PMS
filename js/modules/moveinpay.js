// รับเงินจอง และเงิน ณ วันทำสัญญา (ในหน้าทำสัญญาเช่าคลัง)
// ยอดที่ต้องรับ = รวมเงินประกัน + ค่าเช่าเดือนแรก · เงินจองหักออกจากยอดนี้ · คำนวณที่ core/model.js moveIn
// กติกา: ห้ามเดายอดจากสลิป — อ่านไม่ออกหรือมีหลายยอด เว้นว่างให้ผู้ใช้อ่านเอง · ยอดไม่ตรงต้องระบุเหตุผลก่อนบันทึก · ห้ามคำนวณหัก ณ ที่จ่ายให้เอง
import * as db from '../core/db.js';
import * as M from '../core/model.js';
import * as api from '../core/api.js';
import { isServerMode } from '../core/config.js';
import { esc, fmt, uid, thDate } from '../core/ui.js';
import { compress, fileToDataUrl } from './tenants.js';
import { decodeQR, parseSlipQR, imageHash, slipUses, contractSlipUses, readSlipStrict, samePayee } from '../core/slip.js';

const STAGES = [['book', '1️⃣ เงินจอง'], ['sign', '2️⃣ เงิน ณ วันทำสัญญา']];
const NAME = { book: 'เงินจอง', sign: 'เงิน ณ วันทำสัญญา' };
// ชื่อผู้ให้เช่าแบบย่อ เช่นเดียวกับในสลิปธนาคาร: "บริษัท ก จำกัด" → "บจก. ก"
const shortCo = s => String(s || '').trim().replace(/^บริษัท\s*(.+?)\s*จำกัด$/, 'บจก. $1');
const today = () => new Date().toLocaleDateString('sv');
export const emptyPays = p => ({ book: (p?.book || []).map(x => ({ ...x })), sign: (p?.sign || []).map(x => ({ ...x })), short: p?.short || '', wht: p?.wht || '', over: p?.over || '', overNote: p?.overNote || '' });

export function payPanel({ el, C, tenantId, docSrc, putDoc, changed }) {
  const P = C.pays, all = () => STAGES.flatMap(([s]) => P[s].map(e => [s, e]));
  const fresh = {};   // สลิปที่แนบใหม่ ยังไม่บันทึก
  const reading = new Set(), note = {};   // note = ข้อความผลอ่านของแต่ละรายการ
  const find = id => all().find(([, e]) => e.id === id)?.[1];

  // สลิปใบเดียวกันเคยใช้แล้วหรือไม่: ในบิล ในสัญญาอื่น หรือในหน้านี้เอง
  const dupOf = e => {
    if (!e.slipId) return '';
    const k = { ref: e.slipRef, hash: e.slipHash }, same = (a, b) => a && b && String(a).toUpperCase() === String(b).toUpperCase();
    const b = slipUses(k)[0]; if (b) return `เคยใช้รับชำระบิลคลัง ${b.bill.room} งวด ${b.bill.period}`;
    const c = contractSlipUses(k).find(u => u.tenant.id !== tenantId); if (c) return `เคยใช้ในสัญญาคลัง ${c.tenant.room} (${c.tenant.name || '-'})`;
    return all().some(([, x]) => x !== e && x.slipId && (same(x.slipRef, e.slipRef) || same(x.slipHash, e.slipHash))) ? 'แนบซ้ำกับอีกรายการในหน้านี้' : '';
  };
  const mismatch = e => e.method === 'โอนเงิน' && e.read?.amount > 0 && Number(e.amount) > 0 && e.read.amount !== Number(e.amount);

  const row = (s, e, i) => {
    const tr = e.method === 'โอนเงิน', a = k => (e.auto || []).includes(k) ? 'rd-ok' : tr && e.slipId && !reading.has(e.id) && !e[k] ? 'rd-no' : '';
    return `<div class="wh-doc" data-pe="${e.id}" style="border-style:solid;margin-top:8px">
      <div class="hd"><b>${NAME[s]}${P[s].length > 1 ? ` รายการที่ ${i + 1}` : ''}</b><button type="button" class="btn sm" data-prm>ลบรายการ</button></div>
      <div class="seg" style="display:flex;margin:6px 0"><button type="button" class="btn ${tr ? '' : 'pri'}" data-pm="เงินสด">💵 เงินสด</button><button type="button" class="btn ${tr ? 'pri' : ''}" data-pm="โอนเงิน">🏦 เงินโอน</button></div>
      ${tr ? `<div class="hd"><span>${e.slipId ? '✅ <b>สลิปโอนเงิน</b>' : '⚠️ <b>สลิปโอนเงิน</b> <span class="note">ยังไม่แนบ</span>'}</span><label class="btn sm">📎 ${e.slipId ? 'เปลี่ยนสลิป' : 'แนบสลิป'}<input type="file" accept="image/*" hidden data-pslip></label>${e.slipId && !reading.has(e.id) ? '<button type="button" class="btn sm" data-pread>🔍 อ่านสลิปอีกครั้ง</button>' : ''}</div>
        ${e.slipId ? `<img data-pimg="${e.slipId}" alt="สลิป" style="display:block;max-width:100%;max-height:340px;margin:6px auto;border:1px solid var(--line);border-radius:6px;cursor:zoom-in">` : ''}
        <div data-pnote>${note[e.id] || ''}</div>` : ''}
      <div class="g2"><div><label class="l">จำนวนเงิน (บาท) *</label><input class="f-red ${a('amount')}" data-pk="amount" inputmode="decimal" value="${esc(e.amount ?? '')}"></div>
        <div><label class="l">วันที่รับเงิน *</label><input class="f-blue ${a('date')}" data-pk="date" type="date" max="${today()}" value="${esc(e.date || '')}"></div>
        ${tr ? `<div class="full"><label class="l">ชื่อบัญชีที่รับโอน (ตามสลิป) *</label><input class="f-blue ${a('payee')}" data-pk="payee" value="${esc(e.payee || '')}" placeholder="ดูชื่อบัญชีปลายทางในสลิป">${M.property().legalName ? `<button type="button" class="btn sm" data-ppay style="margin-top:4px;white-space:normal" ${e.payee?.trim() ? 'hidden' : ''}>✓ ในสลิปเป็นชื่อ ${esc(shortCo(M.property().legalName))} — กดเพื่อใส่</button>` : ''}</div>` : ''}
        <div class="full"><label class="l">${tr ? 'เลขอ้างอิง / หมายเหตุ' : 'หมายเหตุ'} (ไม่บังคับ)</label><input class="f-blue" data-pk="ref" value="${esc(e.ref || '')}"></div></div>
      <div data-pwarn></div></div>`;
  };
  const warn = (e, box) => {
    const d = dupOf(e);
    box.innerHTML = (d ? `<div class="err" style="margin-top:6px">⛔ สลิปนี้${esc(d)} — ใช้ซ้ำไม่ได้</div>` : '')
      + (mismatch(e) ? `<div style="margin-top:6px;color:var(--bad)">⚠️ ยอดในสลิป ฿${fmt(e.read.amount)} ไม่ตรงกับยอดที่กรอก ฿${fmt(e.amount)}<label style="display:flex;gap:8px;align-items:center;margin-top:4px"><input type="checkbox" data-pack style="width:auto" ${e.ack ? 'checked' : ''}> ตรวจกับสลิปแล้ว ยืนยันยอดที่กรอก</label></div>` : '')
      + (e.method === 'โอนเงิน' && e.payee?.trim() && M.property().legalName && !samePayee(e.payee, M.property().legalName) ? `<div style="margin-top:6px;color:var(--bad)">⚠️ ชื่อบัญชีที่รับโอนไม่ตรงกับชื่อผู้ให้เช่า (${esc(M.property().legalName)}) กรุณาตรวจกับสลิป</div>` : '');
    const k = box.querySelector('[data-pack]'); if (k) k.onchange = () => { e.ack = k.checked; changed(); };
  };
  // สรุปยอด: คำนวณใหม่ทุกครั้งที่ค่าเช่า เงินประกัน หรือยอดรับเปลี่ยน
  const sum = () => {
    const box = el.querySelector('[data-psum]'); if (!box) return;
    if (C.legacy) return;   // สัญญาเดิมไม่มีขั้นตอนรับเงินนี้
    const m = M.moveIn(C), li = (l, v, st = '') => `<div style="display:flex;justify-content:space-between;gap:10px;padding:2px 0;${st}"><span>${l}</span><b>${v}</b></div>`;
    const head = box.querySelector('[data-pt]'), ask = box.querySelector('[data-pask]');
    head.innerHTML = li('รวมเงินประกัน (ข้อ 3)', '฿' + fmt(m.dep)) + li('ค่าเช่าเดือนแรก', '฿' + fmt(m.rent)) + li('ยอดที่ต้องรับทั้งหมด', '฿' + fmt(m.due), 'border-top:1px solid var(--line)')
      + li('หักเงินจอง', '− ฿' + fmt(m.book)) + li('ต้องรับ ณ วันทำสัญญา', '฿' + fmt(Math.max(0, m.due - m.book)), 'font-size:15px')
      + (P.sign.length ? li('รับแล้ว ณ วันทำสัญญา', '− ฿' + fmt(m.sign)) + (m.wht ? li('หัก ณ ที่จ่าย', '− ฿' + fmt(m.wht)) : '') : '')
      + (P.sign.some(e => !(Number(e.amount) > 0)) || P.book.some(e => !(Number(e.amount) > 0)) ? '<div style="color:var(--bad);font-weight:700">ยังกรอกยอดเงินที่รับไม่ครบ</div>'
        : m.over ? `<div style="color:var(--bad);font-weight:700">⚠️ ยอดรับเกินมา ฿${fmt(m.over)}</div>`
          : !P.sign.length ? '' : m.left > 0 ? `<div style="color:var(--bad);font-weight:700">⚠️ ยอดชำระไม่ครบ — ขาด ฿${fmt(m.left)}</div>` : m.left < 0 ? '<div style="color:var(--bad);font-weight:700">⚠️ หัก ณ ที่จ่ายมากกว่าส่วนที่ขาด</div>'
            : `<div style="color:var(--ok);font-weight:700">✅ ชำระครบ${m.wht ? ` (รวมหัก ณ ที่จ่าย ฿${fmt(m.wht)})` : ''}</div>`);
    const mode = m.over ? 'over' : P.sign.length && m.sign > 0 && m.short ? 'short' : '';
    if (ask.dataset.mode === mode && mode) { const w = ask.querySelector('[data-pwht]'); if (w) w.hidden = P.short !== 'wht'; return; }
    ask.dataset.mode = mode;
    const rd = (n, v, cur, l) => `<label style="display:flex;gap:8px;align-items:center;margin:4px 0"><input type="radio" name="${n}" value="${v}" style="width:auto" ${cur === v ? 'checked' : ''}> ${l}</label>`;
    ask.innerHTML = mode === 'short' ? `<div class="wh-back"><b>มีหัก ณ ที่จ่ายหรือไม่? *</b>${rd('mp-s', 'wht', P.short, 'มี — หัก ณ ที่จ่าย')}<div data-pwht ${P.short === 'wht' ? '' : 'hidden'}><input class="f-red" data-pw inputmode="decimal" placeholder="จำนวนเงินที่หัก (บาท)" value="${esc(P.wht)}"></div>${rd('mp-s', 'none', P.short, 'ไม่มี — ผู้เช่ายังค้างชำระส่วนที่ขาด')}</div>`
      : mode === 'over' ? `<div class="wh-back"><b>จัดการยอดที่เกินอย่างไร? *</b>${rd('mp-o', 'transfer', P.over, 'โอนเงินคืน')}${rd('mp-o', 'cash', P.over, 'คืนเป็นเงินสด')}${rd('mp-o', 'other', P.over, 'เป็นค่าใช้จ่ายอื่นที่จ่ายเพิ่ม')}<input class="f-blue" data-pon placeholder="ชื่อค่าใช้จ่าย / หมายเหตุ" value="${esc(P.overNote)}"></div>` : '';
    ask.querySelectorAll('[name="mp-s"]').forEach(r => r.onchange = () => { P.short = r.value; touch(); });
    ask.querySelectorAll('[name="mp-o"]').forEach(r => r.onchange = () => { P.over = r.value; touch(); });
    const w = ask.querySelector('[data-pw]'); if (w) w.oninput = () => { P.wht = w.value.replace(/,/g, ''); touch(); };
    const o = ask.querySelector('[data-pon]'); if (o) o.oninput = () => { P.overNote = o.value; touch(); };
  };
  const touch = () => { sum(); changed(); };

  const draw = () => {
    el.innerHTML = STAGES.map(([s, l]) => `<div style="margin-bottom:10px"><div class="hd" style="display:flex;justify-content:space-between;align-items:center"><b>${l}</b><button type="button" class="btn sm" data-padd="${s}">＋ ${P[s].length ? 'เพิ่มอีกรายการ' : 'บันทึกรับเงิน'}</button></div>${P[s].map((e, i) => row(s, e, i)).join('')}</div>`).join('')
      + `<div class="rd-box" data-psum><div data-pt></div><div data-pask></div><div class="note" style="margin-top:4px">นับเป็นเงินประกันก่อน ส่วนที่เหลือเป็นค่าเช่าเดือนแรก</div></div>`;
    el.querySelectorAll('[data-padd]').forEach(b => b.onclick = () => { const s = b.dataset.padd; P[s].push({ id: uid('mp-'), method: 'เงินสด', amount: '', date: '', ref: '' }); draw(); changed(); });
    el.querySelectorAll('[data-pe]').forEach(box => {
      const e = find(box.dataset.pe), s = P.book.includes(e) ? 'book' : 'sign';
      box.querySelector('[data-prm]').onclick = () => { if ((Number(e.amount) > 0 || e.slipId) && !window.confirm('ลบรายการรับเงินนี้ใช่ไหม?')) return; P[s] = P[s].filter(x => x !== e); reading.delete(e.id); draw(); changed(); };
      box.querySelectorAll('[data-pm]').forEach(b => b.onclick = () => { if (e.method === b.dataset.pm) return; if (e.slipId && !window.confirm('เปลี่ยนเป็นเงินสดจะเอาสลิปที่แนบออก ใช่ไหม?')) return;
        e.method = b.dataset.pm; for (const k of ['payee', 'slipId', 'slipRef', 'slipHash', 'read', 'auto', 'ack']) delete e[k]; delete note[e.id]; reading.delete(e.id); draw(); changed(); });
      box.querySelectorAll('[data-pk]').forEach(i => i.oninput = () => { const k = i.dataset.pk; e[k] = k === 'amount' ? i.value.replace(/,/g, '').trim() : i.value; if (k === 'amount') e.ack = false;
        e.auto = (e.auto || []).filter(x => x !== k); i.classList.remove('rd-ok', 'rd-no'); if (k === 'payee') { const b = box.querySelector('[data-ppay]'); if (b) b.hidden = !!i.value.trim(); } warn(e, box.querySelector('[data-pwarn]')); touch(); });
      const f = box.querySelector('[data-pslip]'); if (f) f.onchange = () => f.files[0] && attach(e, f.files[0]);
      const pp = box.querySelector('[data-ppay]'); if (pp) pp.onclick = () => { e.payee = shortCo(M.property().legalName); e.auto = (e.auto || []).filter(x => x !== 'payee'); draw(); changed(); };
      const rr = box.querySelector('[data-pread]'); if (rr) rr.onclick = async () => { let u; try { u = fresh[e.slipId] || await docSrc(e.slipId); } catch {} if (u) readIn(e, e.slipId, u); else { note[e.id] = '<div class="err">เปิดรูปสลิปไม่ได้ กรุณาแนบใหม่</div>'; draw(); } };
      const img = box.querySelector('[data-pimg]'); if (img) { docSrc(e.slipId).then(u => { img.src = u; }); img.onclick = () => { const w = window.open(); if (w) w.document.write(`<img src="${img.src}" style="max-width:100%">`); }; }
      warn(e, box.querySelector('[data-pwarn]'));
    });
    sum();
  };

  const attach = async (e, file) => {
    const id = uid('slip-');
    let url; try { url = await compress(await fileToDataUrl(file), 1600); } catch { note[e.id] = '<div class="err">เปิดไฟล์รูปไม่ได้</div>'; return draw(); }
    // ยอด/วันที่ที่ระบบเติมจากสลิปใบเก่าต้องล้างก่อน · ค่าที่ผู้ใช้พิมพ์เองคงไว้
    for (const k of e.auto || []) e[k] = '';
    Object.assign(e, { slipId: id, slipRef: '', slipHash: '', read: null, auto: [], ack: false }); fresh[id] = url; putDoc(id, url);
    return readIn(e, id, url);
  };
  // อ่านสลิป: เติมเฉพาะช่องที่ว่าง ไม่ทับค่าที่กรอกไว้
  const readIn = async (e, id, url) => {
    const on = () => find(e.id) === e && e.slipId === id && el.isConnected; e.auto ||= []; reading.add(e.id);
    const say = t => { note[e.id] = `<div class="note">${esc(t)}</div>`; if (on()) { const n = el.querySelector(`[data-pe="${e.id}"] [data-pnote]`); if (n) n.innerHTML = note[e.id]; } };
    note[e.id] = '<div class="note">🔍 กำลังอ่านสลิป…</div>'; draw(); changed();
    let r = { amount: 0, date: '', reference: '' }, err = '';
    try {
      const hash = await imageHash(url); let qr = null; try { qr = parseSlipQR(await decodeQR(url)); } catch {}
      if (!on()) return; e.slipHash ||= hash; if (qr) e.slipRef ||= qr.ref;
      r = await readSlipStrict(url, { google: isServerMode() && navigator.onLine ? async u => (await api.call('ocrSlip', { dataUrl: u })).text : null, onMsg: say, lessor: M.property().legalName });
    } catch (x) { err = x.message; }
    if (!on()) { if (find(e.id) !== e || !e.slipId) reading.delete(e.id); return; }
    reading.delete(e.id);
    e.read = { amount: r.amount, date: r.date, via: r.via || '' }; if (!e.slipRef && r.reference) e.slipRef = r.reference;
    if (!e.ref && e.slipRef) e.ref = e.slipRef;
    if (r.amount > 0 && !(Number(e.amount) > 0)) { e.amount = String(r.amount); e.auto.push('amount'); }
    if (r.date && r.date <= today() && !e.date) { e.date = r.date; e.auto.push('date'); }
    if (r.payee && !e.payee?.trim()) { e.payee = r.payee; e.auto.push('payee'); }
    note[e.id] = `<div class="rd-box" style="margin-bottom:6px">${r.amount > 0 ? `✅ ยอดในสลิป <b>฿${fmt(r.amount)}</b>` : '<span class="no">✍️ อ่านยอดเงินไม่ออก — กรุณาดูสลิปแล้วกรอกเอง</span>'}<br>${r.date ? `${r.date > today() ? '⚠️ วันที่ในสลิปเป็นวันในอนาคต กรุณากรอกเอง' : `✅ วันที่โอน <b>${thDate(r.date)}</b>`}` : '<span class="no">✍️ อ่านวันที่ไม่ออก — กรุณากรอกเอง</span>'}<br>${r.payee ? `✅ ชื่อบัญชีที่รับโอน <b>${esc(r.payee)}</b>` : '<span class="no">✍️ อ่านชื่อบัญชีที่รับโอนไม่ออก — กรุณาดูสลิปแล้วกรอกเอง</span>'}
      <div class="note">${r.via ? `อ่านด้วย${esc(r.via)} · ` : ''}กรุณาเทียบกับสลิปก่อนบันทึก${err ? ' · ' + esc(err) : ''}</div></div>`;
    draw(); changed();
  };

  // ตรวจก่อนบันทึก: คืนข้อความผิดพลาด หรือ '' ถ้าผ่าน · 'cancel' = ผู้ใช้ขอกลับไปตรวจ
  const check = () => {
    if (C.legacy) return '';
    for (const [s, e] of all()) {
      const n = NAME[s];
      if (reading.has(e.id)) return `กำลังอ่านสลิป${n} กรุณารอสักครู่`;
      if (e.method === 'โอนเงิน' && !e.slipId) return `${n}: จ่ายด้วยเงินโอน กรุณาแนบสลิป`;
      if (!(Number(e.amount) > 0)) return `${n}: กรุณากรอกจำนวนเงิน${e.slipId ? 'ตามสลิป' : ''}`;
      if (!e.date || e.date > today()) return `${n}: กรุณากรอกวันที่รับเงินให้ถูกต้อง`;
      if (e.method === 'โอนเงิน' && !e.payee?.trim()) return `${n}: กรุณากรอกชื่อบัญชีที่รับโอนตามสลิป`;
      const d = dupOf(e); if (d) return `${n}: สลิปนี้${d} ใช้ซ้ำไม่ได้`;
      if (mismatch(e) && !e.ack) return `${n}: ยอดในสลิปไม่ตรงกับยอดที่กรอก กรุณาแก้ยอด หรือติ๊กยืนยัน`;
    }
    const m = M.moveIn(C);
    if (m.over && !P.over) return `รับเงินเกินมา ฿${fmt(m.over)} กรุณาเลือกวิธีจัดการยอดที่เกิน`;
    if (m.over && P.over === 'other' && !P.overNote.trim()) return 'กรุณาใส่ชื่อค่าใช้จ่ายของยอดที่เกิน';
    if (P.sign.length && m.short) {
      if (!P.short) return `เงิน ณ วันทำสัญญาขาด ฿${fmt(m.short)} กรุณาระบุว่ามีหัก ณ ที่จ่ายหรือไม่`;
      if (P.short === 'wht' && !(Number(P.wht) > 0)) return 'กรุณากรอกจำนวนเงินหัก ณ ที่จ่าย';
      if (m.left < 0) return `หัก ณ ที่จ่ายมากกว่าส่วนที่ขาด ฿${fmt(m.short)}`;
    }
    const au = all().filter(([, e]) => e.auto?.length);
    if (au.length && !window.confirm(`ค่าที่ระบบอ่านจากสลิป:\n${au.map(([s, e]) => `• ${NAME[s]} ฿${fmt(e.amount)} วันที่ ${thDate(e.date)}${e.payee ? ` เข้าบัญชี ${e.payee}` : ''}`).join('\n')}\n\nตรวจเทียบกับสลิปแล้วใช่ไหม?`)) return 'cancel';
    for (const [, e] of au) e.auto = [];
    if (!m.short || !P.sign.length) { P.short = ''; P.wht = ''; } else if (P.short !== 'wht') P.wht = '';
    if (!m.over) { P.over = ''; P.overNote = ''; }
    return '';
  };
  // เก็บรูปสลิปที่แนบใหม่ แล้วเข้าคิวอัปโหลด Google Drive (โฟลเดอร์ slip)
  const saveSlips = async rec => {
    for (const [s, e] of all()) {
      const url = fresh[e.slipId]; if (!url) continue;
      await db.putPhoto({ id: e.slipId, dataUrl: url, name: `สลิป-${rec.room}-${NAME[s]}-${e.date}.jpg`, tenantId: rec.id, createdAt: new Date().toISOString() });
      await db.queue({ kind: 'photo', photoId: e.slipId, folder: 'slip' }); delete fresh[e.slipId];
    }
  };
  draw();
  // สัญญาที่บันทึกไว้ก่อนมีช่องชื่อบัญชี: อ่านชื่อจากสลิปที่แนบไว้ให้เอง (เฉพาะช่องที่ว่าง) อ่านไม่ออกให้ผู้ใช้กรอก
  if (!C.legacy) (async () => {
    for (const [, e] of all()) {
      if (e.method !== 'โอนเงิน' || !e.slipId || e.payee?.trim()) continue;
      const id = e.slipId; let u; try { u = await docSrc(id); } catch {}
      if (u && el.isConnected && e.slipId === id && !e.payee?.trim() && !reading.has(e.id)) await readIn(e, id, u);
    }
  })();
  return { sum, draw, check, saveSlips };
}
