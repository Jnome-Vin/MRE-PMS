// อ่านหนังสือรับรองบริษัท/ห้างหุ้นส่วน → ชื่อ เลขทะเบียน 13 หลัก ที่ตั้ง กรรมการผู้ลงนาม วันที่ออก
// กติกา: ห้ามเดา — ค่าที่ไม่ผ่านการตรวจจะไม่ถูกส่งกลับ ช่องนั้นให้ผู้ใช้อ่านเอง
//  เลขทะเบียน = ต้องผ่านเลขตรวจสอบ · ที่ตั้ง = ต้องจบด้วยจังหวัดที่มีจริง · กรรมการ = ชื่อต้องตรงกันทั้งรายชื่อกรรมการและข้ออำนาจลงนาม
// ลำดับการอ่าน: ข้อความในไฟล์ PDF → Google (ฟรี ต้องเชื่อม Google) → ตัวอ่านในเครื่อง (ใช้เฉพาะคำที่มั่นใจสูง)
import { ocrLocalData } from './slip.js';
import { validThaiId } from './idcard.js';
import { isServerMode } from './config.js';
import * as api from './api.js';

export const CERT_FIELDS = [['tenantName', 'ชื่อนิติบุคคล'], ['tenantTaxId', 'เลขประจำตัวผู้เสียภาษี'], ['tenantAddress', 'ที่ตั้งสำนักงานใหญ่'], ['tenantSigner', 'กรรมการผู้มีอำนาจลงนาม'], ['certDate', 'วันที่ออกหนังสือรับรอง']];
const MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const PROV = 'กรุงเทพมหานคร กระบี่ กาญจนบุรี กาฬสินธุ์ กำแพงเพชร ขอนแก่น จันทบุรี ฉะเชิงเทรา ชลบุรี ชัยนาท ชัยภูมิ ชุมพร เชียงราย เชียงใหม่ ตรัง ตราด ตาก นครนายก นครปฐม นครพนม นครราชสีมา นครศรีธรรมราช นครสวรรค์ นนทบุรี นราธิวาส น่าน บึงกาฬ บุรีรัมย์ ปทุมธานี ประจวบคีรีขันธ์ ปราจีนบุรี ปัตตานี พระนครศรีอยุธยา พะเยา พังงา พัทลุง พิจิตร พิษณุโลก เพชรบุรี เพชรบูรณ์ แพร่ ภูเก็ต มหาสารคาม มุกดาหาร แม่ฮ่องสอน ยโสธร ยะลา ร้อยเอ็ด ระนอง ระยอง ราชบุรี ลพบุรี ลำปาง ลำพูน เลย ศรีสะเกษ สกลนคร สงขลา สตูล สมุทรปราการ สมุทรสงคราม สมุทรสาคร สระแก้ว สระบุรี สิงห์บุรี สุโขทัย สุพรรณบุรี สุราษฎร์ธานี สุรินทร์ หนองคาย หนองบัวลำภู อ่างทอง อำนาจเจริญ อุดรธานี อุตรดิตถ์ อุทัยธานี อุบลราชธานี'.split(' ');

const norm = s => String(s || '').replace(/ํ([่-๋]?)า/g, '$1ำ').replace(/[๐-๙]/g, d => '๐๑๒๓๔๕๖๗๘๙'.indexOf(d)).replace(/[\u200b-\u200d\ufeff]/g, '').replace(/[ \t\u00a0]+/g, ' ');
const flat = s => s.replace(/\s+/g, ' ').trim();
const key = s => s.replace(/\s+/g, '');
// ข้อความเสียหาย (อักขระแปลก สระ/วรรณยุกต์ลอย วรรณยุกต์ซ้อน) → ถือว่าอ่านไม่ออก
const sane = s => !!s && !/[^ก-๙A-Za-z0-9 .,()\/&'’"\-–#:]/.test(s) && !/(^|[ .,(\/])[ะาำัิ-ฺ็-๎]/.test(s) && !/[่-๋]{2}|[ัิ-ู]{2}/.test(s) && !/ [ก-ฮ](?= [ก-ฮ] )/.test(s);
const PERSON = /(นายแพทย์|แพทย์หญิง|นางสาว|นาย|นาง|น\.ส\.|ว่าที่ ?ร\.[ตทอ]\.|Mr\.?|Mrs\.?|Miss|Ms\.?) ?([ก-๙]{2,}|[A-Za-z]{2,}) ((?:ณ |สกุล ?|ศรี )?[ก-๙]{2,}|[A-Za-z]{2,}(?: [A-Z][A-Za-z]+)?)(?=[\s\/,.)]|$)/g;   // นามสกุลต้องจบคำจริง ไม่ใช่ขาดกลางคำ
const persons = s => [...flat(s).matchAll(PERSON)].map(m => flat(m[0].replace(/^(นาย|นางสาว|นาง) /, '$1'))).filter(sane);
const uniq = a => [...new Map(a.map(x => [key(x), x])).values()];

export function parseCert(raw) {
  const t = norm(raw), out = { persons: [], clause: '' };
  // ชื่อ: ทุกแห่งที่ระบุชื่อต้องตรงกัน
  const nm = [...t.matchAll(/ชื่อ ?(?:บริษัท|ห้างหุ้นส่วน(?:จำกัด|สามัญนิติบุคคล)?) ?[:"“]* ?\n? ?((?:บริษัท|ห้างหุ้นส่วน)[\s\S]{3,140}?)["”]?\s*(?=\n\s*2 ?\.| 2\. |กรรมการของบริษัท|หุ้นส่วนของห้าง|\n\s*หุ้นส่วน|$)/g)]
    .map(m => flat(m[1])).map(s => (/^บริษัท/.test(s) ? s.match(/^(บริษัท .+? จำกัด(?: ?\(มหาชน\))?)$/)?.[1] : s.match(/^ห้างหุ้นส่วน(?:จำกัด|สามัญนิติบุคคล) ?.{2,}$/)?.[0]) || '').filter(sane);
  if (nm.length && uniq(nm).length === 1) out.tenantName = nm[0];
  // เลขทะเบียนนิติบุคคล 13 หลัก ขึ้นต้นด้วย 0 และผ่านเลขตรวจสอบ
  const ids = [...new Set([...t.matchAll(/(?<!\d)0(?:[ -]?\d){12}(?![ -]?\d)/g)].map(m => m[0].replace(/\D/g, '')).filter(validThaiId))];
  if (ids.length === 1) out.tenantTaxId = ids[0];
  // ที่ตั้งสำนักงานใหญ่
  const ad = t.match(/สำนักงาน(?:แห่ง)?ใหญ่[ \n]*(?:ตั้งอยู่)?[ \n]*(?:ณ )?(?:เลขที่|ที่)?[ :]*\n? ?([\s\S]{10,320}?)(?=\n\s*6 ?\.| 6\. |วัตถุ|สำนักงานสาขา|ออกให้|$)/);
  if (ad) {
    const s = flat(ad[1]).replace(/^เลขที่ ?/, ''), ends = PROV.map(p => { const m = s.match(new RegExp(`^(.*?(?:จังหวัด ?|จ\\. ?|${p === 'กรุงเทพมหานคร' ? '' : '(?!)'})${p})(?![ก-๙])( ?\\d{5}(?!\\d))?`)); return m && m[0]; }).filter(Boolean);
    const a = ends.sort((x, y) => x.length - y.length)[0];
    if (a && /\d/.test(a) && a.length >= 15 && sane(a)) out.tenantAddress = a;
  }
  // กรรมการ: รายชื่อ (ข้อ 2) เทียบกับข้ออำนาจลงนาม (ข้อ 3)
  const bind = t.match(/(?:กรรมการ(?:ซึ่ง|ผู้)?(?:มีอำนาจ)?ลงชื่อผูกพันบริษัท(?:ได้)?|หุ้นส่วนผู้จัดการ)[ \n]*(?:ได้)?[ \n]*(?:มี[^\n]{0,20}คน)?[ \n]*(?:คือ|ได้แก่|ดังนี้)?[ :]*([\s\S]{4,700}?)(?=\n\s*4 ?\.| 4\. |ข้อจำกัดอำนาจ|ทุนจดทะเบียน|ทุน[ ,])/);
  const list = t.match(/(?:กรรมการของบริษัท|หุ้นส่วนของห้าง)[\s\S]{0,1500}?(?=จำนวนหรือชื่อกรรมการ|กรรมการ(?:ซึ่ง|ผู้)?(?:มีอำนาจ)?ลงชื่อ|\n\s*3 ?\.\s*(?:หุ้นส่วนผู้จัดการ|จำนวน))/);
  const dirs = list ? uniq(persons(list[0])) : [];
  if (bind) {
    const c = flat(bind[1]).replace(/[\/ ]+$/, ''), names = uniq(persons(c)), known = new Set(dirs.map(key));
    out.clause = sane(c) ? c.slice(0, 300) : '';
    const sure = names.length > 0 && names.every(n => known.has(key(n))), open = /หรือ|คนใดคนหนึ่ง|กรรมการอื่น|อีก ?(?:หนึ่ง|สอง|สาม|\d)|ใน ?(?:จำนวน|กรรมการ)/.test(c);
    const titles = (c.match(/นางสาว|นาย|นาง|น\.ส\.|Mr|Mrs|Miss|Ms/g) || []).length;
    if (sure && !open && titles === names.length && (names.length === 1 || /ร่วมกัน|และ|ร่วมกับ/.test(c))) out.tenantSigner = names.join(' และ ');
  }
  out.persons = dirs;
  // วันที่ออก
  const dt = [...t.matchAll(/ออกให้[ \n]*ณ?[ \n]*วันที่[ \n]*(\d{1,2})[ \n]*(?:เดือน)?[ \n]*([ก-๙]+)[ \n]*(?:พ\.? ?ศ\.?)?[ \n]*(25\d{2})(?!\d)/g)].map(m => {
    const mo = MONTHS.indexOf(m[2]) + 1, y = +m[3] - 543, d = new Date(y, mo - 1, +m[1]);
    return mo && d.getDate() === +m[1] && d <= new Date() ? `${y}-${String(mo).padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; });
  if (dt.length && dt[0] && new Set(dt).size === 1) out.certDate = dt[0];
  return out;
}

// ตัวอ่านในเครื่อง: ใช้เฉพาะค่าที่ทุกคำมั่นใจสูง (เลข 13 หลักใช้เลขตรวจสอบแทน)
const MIN_CONF = 88;
function onlySure(r, words) {
  // เรียงทุกตัวอักษรพร้อมค่าความมั่นใจของคำนั้น แล้วหาตำแหน่งของค่าที่อ่านได้: ทุกคำในตำแหน่งนั้นต้องมั่นใจ
  const ch = [];
  for (const wd of words) for (const c of norm(wd.text).replace(/\s+/g, '')) {
    if (c === 'า' && ch.length) { const a = ch.at(-1), b = ch.at(-2), lo = Math.min(wd.confidence, a.p);
      if (a.c === 'ํ') { a.c = 'ำ'; a.p = lo; continue; }
      if (/[่-๋]/.test(a.c) && b?.c === 'ํ') { b.c = a.c; a.c = 'ำ'; a.p = b.p = Math.min(lo, b.p); continue; } }
    ch.push({ c, p: wd.confidence });
  }
  const all = ch.map(x => x.c).join('');
  const ok = v => { const k = key(v); for (let at = all.indexOf(k); k && at >= 0; at = all.indexOf(k, at + 1)) if (ch.slice(at, at + k.length).every(x => x.p >= MIN_CONF)) return true; return false; };
  for (const k of ['tenantName', 'tenantAddress']) if (r[k] && !ok(r[k])) delete r[k];
  if (r.tenantSigner && !r.tenantSigner.split(' และ ').every(ok)) delete r.tenantSigner;
  if (r.certDate) { const [y, m, d] = r.certDate.split('-'), mo = MONTHS[+m - 1], yy = +y + 543;
    if (![`${+d}${mo}พ.ศ.${yy}`, `${d}${mo}พ.ศ.${yy}`, `${+d}เดือน${mo}พ.ศ.${yy}`, `${d}เดือน${mo}พ.ศ.${yy}`, `${+d}${mo}${yy}`].some(ok)) delete r.certDate; }
  r.persons = r.persons.filter(ok); if (r.clause && !ok(r.clause)) r.clause = '';
  return r;
}
const FK = CERT_FIELDS.map(x => x[0]);
// รวมผลหลายรอบ: ค่าแรกที่ได้ใช้ก่อน · ถ้ารอบหลังได้ค่าไม่ตรงกัน = ไม่แน่ใจ → ไม่ใช้
const merge = (a, b, clash) => { for (const k of FK) { if (!b[k]) continue; if (!a[k]) a[k] = b[k]; else if (key(a[k]) !== key(b[k])) clash.add(k); }
  if (!a.persons.length) a.persons = b.persons; if (!a.clause) a.clause = b.clause; return a; };
const done = r => FK.every(k => r[k]);

// pages = รูปทีละหน้า (dataURL) · pdfText = ข้อความในไฟล์ PDF (ถ้ามี) → { ค่าที่อ่านได้, persons, clause, via }
export async function readCert(pages, pdfText = '', onMsg = () => {}) {
  const clash = new Set(), via = []; let r = { persons: [], clause: '' };
  const strip = () => { clash.forEach(k => delete r[k]); return { ...r, via }; };
  if (pdfText) {
    // PDF หลายไฟล์ทำวรรณยุกต์/สระหายจากข้อความ → ใช้ได้เฉพาะเลขทะเบียน (มีเลขตรวจสอบ) ที่เหลืออ่านจากภาพ
    const whole = !/[\u0000-\u0008\ue000-\uf8ff\ufffd]/.test(pdfText) && /ชื่อ/.test(pdfText) && /ที่/.test(pdfText), p = parseCert(pdfText);
    r = merge(r, whole ? p : { tenantTaxId: p.tenantTaxId, persons: [], clause: '' }, clash); if (FK.some(k => r[k])) via.push('ข้อความในไฟล์ PDF'); if (done(r)) return strip();
  }
  const use = pages.slice(0, 3); let google = false, err = '';
  if (isServerMode() && navigator.onLine) {
    try { let all = '';
      for (let i = 0; i < use.length; i++) { onMsg(`🔍 กำลังอ่านหน้า ${i + 1}/${use.length} ด้วย Google…`); all += '\n' + (await api.call('ocrSlip', { dataUrl: use[i] })).text; if (done(merge({ ...r }, parseCert(all), new Set()))) break; }
      r = merge(r, parseCert(all), clash); google = true; via.push('Google');
    } catch (e) { err = e.message; }
  }
  if (!google) {
    let text = '', words = [];
    for (let i = 0; i < use.length; i++) { const d = await ocrLocalData(use[i], p => onMsg(`🔍 กำลังอ่านหน้า ${i + 1}/${use.length}… ${p}%`)); text += '\n' + d.text; words = words.concat(d.words || []); if (done(onlySure(parseCert(text), words))) break; }
    r = merge(r, onlySure(parseCert(text), words), clash); via.push('ตัวอ่านในเครื่อง');
  }
  return { ...strip(), err };
}
