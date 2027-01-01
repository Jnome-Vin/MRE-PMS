// จุดเริ่มต้นของแอป: โหลดฐานข้อมูล → เข้าสู่ระบบ → แสดงเมนูตามสิทธิ์
// เพิ่มโมดูลใหม่: สร้างไฟล์ใน js/modules/ แล้วเพิ่มใน MODULES ด้านล่าง
import { APP, KEY, UNIT, FLOOR, feature } from './core/config.js';
import * as db from './core/db.js';
import * as auth from './core/auth.js';
import * as sync from './core/sync.js';
import { $, esc, toast, openModal, closeModal, periodLabel } from './core/ui.js';
import * as seed from './data/seed.js';
import { renderLogin, renderSetup, renderChangePassword, openReauth } from './modules/login.js';

import dashboard from './modules/dashboard.js';
import floorplan from './modules/floorplan.js';
import parking from './modules/parking.js';
import billing from './modules/billing.js';
import tenants from './modules/tenants.js';
import reports from './modules/reports.js';
import users from './modules/users.js';
import settings from './modules/settings.js';
import audit from './modules/audit.js';
import * as sec from './core/security.js';
import { showLock } from './modules/lock.js';
import * as acc from './core/access.js';
import { preloadAssets } from './core/docs.js';
import { migrateData, workingPeriod, rooms as allRooms, tenantOf, isJoinedRoom } from './core/model.js';
import { checkBirthdays } from './modules/birthdays.js';
import { printScreen } from './core/print.js';
import { loadFile as loadLayoutFile } from './core/layout.js';

const MODULES = [dashboard, floorplan, parking, billing, tenants, reports, users, audit, settings].filter(m => m.id !== 'parking' || feature('parking'));
document.title = APP.name + ' · ' + APP.product;
let currentId = 'dashboard', currentArg = null;

// แท็บที่เปิดค้างไว้: ตรวจรุ่นใหม่เองทุก 5 นาที และทุกครั้งที่กลับมาที่แท็บ
// รุ่นใหม่มาแล้ว → โหลดใหม่ให้เองเฉพาะตอนไม่มีงานค้าง (ไม่มีหน้าต่างเปิด ไม่ได้พิมพ์อะไรไว้ และเพิ่งเปิดหรือไม่ได้ดูแท็บอยู่) นอกนั้นขึ้นแถบให้กดเอง
let typed = false;
document.addEventListener('input', e => { if (!e.target.closest?.('.zoomer')) typed = true; }, true);
function newVersion() {
  const idle = !typed && !document.querySelector('#modal.on');
  if (idle && (performance.now() < 15000 || document.visibilityState === 'hidden')) { location.reload(); return; }
  if (document.getElementById('newver')) return;
  const b = document.createElement('button');
  b.id = 'newver'; b.className = 'no-print'; b.type = 'button'; b.textContent = '🔄 มีโปรแกรมรุ่นใหม่ — บันทึกงานที่ทำอยู่ แล้วกดที่นี่';
  b.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:900;max-width:94vw;padding:10px 18px;border:2px solid #fff;border-radius:10px;background:#c62828;color:#fff;font-family:inherit;font-size:15px;font-weight:600;box-shadow:0 4px 16px rgba(0,0,0,.35);cursor:pointer';
  b.onclick = () => { if ((typed || document.querySelector('#modal.on')) && !window.confirm('บันทึกงานที่ทำอยู่แล้วใช่ไหม?\nข้อมูลที่ยังไม่บันทึกจะหายไป')) return; location.reload(); };
  document.body.append(b);
}
function watchVersion(reg) {
  let last = 0;
  const check = () => { if (!navigator.onLine || Date.now() - last < 60000) return; last = Date.now(); reg.update().catch(() => {}); };
  setInterval(check, 5 * 60000);
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); else if (document.getElementById('newver')) newVersion(); });
}

export const nav = {
  go(id, arg = null) { typed = false; currentId = id; currentArg = arg; renderShell(); },
  refresh() { renderView(); },
};

async function boot() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // เวอร์ชันใหม่ติดตั้งเสร็จ → โหลดหน้าใหม่ครั้งเดียวให้ใช้ไฟล์ใหม่ทันที
    // Ctrl+Shift+R ทำให้ controller ว่าง จึงดูจากการติดตั้งเดิมด้วย
    const hadController = !!navigator.serviceWorker.controller || !!(await navigator.serviceWorker.getRegistration().catch(() => null))?.active;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) newVersion(); });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => { watchVersion(r); return r.update(); }).catch(() => {});
  }
  await db.open();
  if (db.isEmpty() && !(await db.meta('seeded'))) await loadSeed();
  await migrateData();
  await loadLayoutFile();   // ผังจากไฟล์ app/layout/layout.json (ถ้ามีและใหม่กว่า)
  await sync.init();
  preloadAssets();
  let restored = auth.restore();
  // เปิดมาจากศูนย์รวม login พร้อม "ตั๋ว" (#sso=…) → แลกเป็น session ของโครงการนี้ แล้วลบตั๋วออกจากแถบที่อยู่ทันที
  const sso = /[#&]sso=([\w.-]+)/.exec(location.hash);
  if (sso) {
    history.replaceState(null, '', location.pathname + location.search);
    try { await auth.ssoLogin(sso[1]); restored = null; } catch (e) { setTimeout(() => toast('เข้าสู่ระบบผ่านศูนย์รวมไม่สำเร็จ: ' + e.message, 6000), 500); }
  }
  route();
  // ความปลอดภัย: ล็อกหน้าจอเมื่อไม่ได้ใช้งาน · เปิดแอปใหม่หลังทิ้งไว้นาน หรือปิดไปทั้งที่ล็อกอยู่ ต้องปลดล็อกก่อน
  if (restored && (sec.isLocked() || sec.idleExceeded())) showLock();
  sec.startIdleWatch(() => { if (auth.current()) showLock(); });
  db.onChange(col => {   // ข้อมูลจากเครื่องอื่นเข้ามา → วาดหน้าใหม่ถ้าผู้ใช้ไม่ได้กำลังพิมพ์
    if (col === 'outbox' || !auth.current()) return;
    const a = document.activeElement;
    if (!$('#modal').classList.contains('on') && !(a && /INPUT|SELECT|TEXTAREA/.test(a.tagName))) scheduleRender();
  });
}

// โมดูลอื่นขอเปลี่ยนหน้าได้โดยไม่ต้องรู้จัก nav โดยตรง
document.addEventListener('app-nav', e => nav.go(e.detail.id, e.detail.arg || null));
// ปุ่ม 🖨️ มุมขวาบนของทุกป๊อปอัป
document.addEventListener('click', e => { if (e.target.closest('.modal-print')) printScreen(); });

// ปุ่มซูมหน้าจอมุมขวาล่าง: ขยาย/ย่อเฉพาะพื้นที่เนื้อหา (เมนูซ้ายคงขนาดเดิม) · จำค่าไว้ในเครื่องนี้
function zoomBar() {
  const MIN = 50, MAX = 200, STEP = 10;
  const read = () => { try { return Number(localStorage.getItem(KEY('zoom'))) || 100; } catch { return 100; } };
  const bar = document.createElement('div'); bar.className = 'zoomer no-print';
  bar.innerHTML = `<button type="button" data-z="-" title="ย่อ" aria-label="ย่อหน้าจอ">−</button>
    <input type="range" min="${MIN}" max="${MAX}" step="${STEP}" aria-label="ขนาดหน้าจอ">
    <button type="button" data-z="+" title="ขยาย" aria-label="ขยายหน้าจอ">+</button>
    <button type="button" data-z="0" class="pct" title="กลับเป็น 100%"></button>`;
  const range = bar.querySelector('input'), pct = bar.querySelector('.pct');
  const set = v => {
    v = Math.min(MAX, Math.max(MIN, Math.round(v / STEP) * STEP));
    document.documentElement.style.setProperty('--ui-zoom', v / 100);
    document.documentElement.classList.toggle('zoom-in', v > 100);   // ขยายแล้ว: แผงรายละเอียดย้ายลงใต้ผัง ให้ผังใหญ่ขึ้นจริง
    range.value = v; pct.textContent = v + '%';
    try { localStorage.setItem(KEY('zoom'), v); } catch {}
  };
  range.oninput = () => set(+range.value);
  bar.querySelectorAll('[data-z]').forEach(b => b.onclick = () => set(b.dataset.z === '0' ? 100 : +range.value + (b.dataset.z === '+' ? STEP : -STEP)));
  document.body.appendChild(bar); set(read());
}
zoomBar();

let rt; const scheduleRender = () => { clearTimeout(rt); rt = setTimeout(renderView, 300); };

async function loadSeed() {
  await db.putMany('rooms', seed.rooms.map(stamp));
  await db.putMany('slots', seed.slots.map(stamp));
  await db.putMany('settings', seed.settings.map(stamp));
  await db.meta('seeded', true);
}
// วันที่เก่าเพื่อให้ข้อมูลจาก server/ไฟล์นำเข้าทับได้เสมอ
function stamp(o) { return { ...o, updatedAt: '2000-01-01T00:00:00.000Z', updatedBy: 'seed' }; }

function route() {
  const root = $('#root');
  if (auth.needsSetup()) return renderSetup(root, route);
  const s = auth.current();
  if (!s) return renderLogin(root, route);
  if (s.mustChange) return renderChangePassword(root, route, { forced: true });
  // เพิ่งเข้าสู่ระบบ: ล้างสถานะ "ต้องเข้าสู่ระบบ" ที่ค้างจากตอนเปิดแอปก่อน login แล้วซิงก์ทันที (ดึงข้อมูลจาก server)
  if (s.token) { sync.tokenReady(); sync.run(); }
  renderShell();
}

// เมนูซ้ายแบบซ่อนอัตโนมัติ: เหลือแถบไอคอน เลื่อนเมาส์มาแล้วขยาย (จำค่าไว้ในเครื่องนี้)
function autoHide(v) {
  try {
    if (v === undefined) return localStorage.getItem(KEY('autohide')) === '1';
    localStorage.setItem(KEY('autohide'), v ? '1' : '0');
  } catch { return false; }
}

// เมนูที่มีไอคอนรูปภาพ (assets/nav/<id>.png) — เมนูอื่นใช้อีโมจิจาก m.icon
const NAV_IMG = new Set(['dashboard', 'floorplan', 'parking', 'billing', 'tenants', 'reports', 'users']);
// เมนูที่ผู้ใช้เห็น = ผ่านสิทธิ์ตามระดับ และไม่ถูกซ่อนรายคน (core/access.js)
const visible = () => MODULES.filter(m => (!m.perm || auth.can(m.perm)) && !acc.current().hide.includes(m.id));

function renderShell() {
  const s = auth.current(); if (!s) return route();
  if (!visible().some(m => m.id === currentId)) currentId = visible()[0]?.id || 'dashboard';
  $('#root').innerHTML = `
  <div class="app ${autoHide() ? 'autohide' : ''}">
    <nav class="side">
      <div class="side-logo"><img src="assets/brand-logo.png" alt=""></div>
      <div class="brand"><h1>${esc(APP.name)}</h1><div class="sub">${esc(APP.product)} · v${APP.version}</div></div>
      <div class="items">${visible().map(m => `<button data-m="${m.id}" class="${m.id === currentId ? 'on' : ''}" title="${esc(m.title)}"><i class="${NAV_IMG.has(m.id) ? 'pic' : ''}">${NAV_IMG.has(m.id) ? `<img src="assets/nav/${m.id}.png" alt="">` : m.icon}</i><span>${esc(m.title)}</span></button>`).join('')}</div>
      <div class="me"><div class="who"><b>${esc(s.name || s.email)}</b><br>${auth.ROLES[s.role]}</div>
        <button data-lock title="ล็อกหน้าจอ (ต้องใส่รหัสผ่านเพื่อใช้ต่อ)"><i>🔒</i><span>ล็อกหน้าจอ</span></button><button data-pw title="เปลี่ยนรหัสผ่าน"><i>🔑</i><span>เปลี่ยนรหัสผ่าน</span></button><button data-out title="ออกจากระบบ"><i>⏻</i><span>ออกจากระบบ</span></button>
        <label class="ah" title="ซ่อนเมนูเหลือแค่ไอคอน เลื่อนเมาส์มาที่เมนูเพื่อขยาย"><input type="checkbox" data-autohide ${autoHide() ? 'checked' : ''}><span>ซ่อนเมนูอัตโนมัติ</span></label></div>
    </nav>
    <main>
      <div id="meterbar"></div>
      <div class="statusbar" id="statusbar"></div>
      <section id="view"></section>
    </main>
  </div>`;
  $('#root').querySelectorAll('[data-m]').forEach(b => b.onclick = () => nav.go(b.dataset.m));
  $('[data-out]').onclick = () => { auth.logout(); meterAck = ''; route(); };
  $('[data-lock]').onclick = () => showLock();
  $('[data-autohide]').onchange = e => { autoHide(e.target.checked); $('.app').classList.toggle('autohide', e.target.checked); };
  $('[data-pw]').onclick = () => {
    const box = openModal('<div id="pwbox"></div>');
    renderChangePassword(box.querySelector('#pwbox'), () => { closeModal(); toast('เปลี่ยนรหัสผ่านแล้ว'); }, { forced: false });
  };
  if (unsubStatus) unsubStatus();
  unsubStatus = sync.onStatus(renderStatus);
  renderView();
  meterBar();
  unsubMeter?.(); unsubMeter = db.onChange(col => { if (['bills', 'tenants', 'rooms'].includes(col)) meterBar(); });   // ออกบิลแล้วแถบเตือนหายทันที
  setTimeout(() => checkBirthdays().catch(console.error), 600);   // เตือนวันเกิดผู้เช่าเดือนนี้ (วันละครั้ง)
}
let unsubStatus = null, unsubMeter = null;

function renderView() {
  const el = $('#view'); if (!el) return;
  const m = visible().find(x => x.id === currentId);
  if (!m) { el.innerHTML = '<div class="card empty">บัญชีนี้ยังไม่ได้รับสิทธิ์เห็นเมนูใด กรุณาติดต่อผู้ดูแลระบบ</div>'; return; }
  try { m.render(el, nav, currentArg); } catch (e) { console.error(e); el.innerHTML = `<div class="card">เกิดข้อผิดพลาด: ${esc(e.message)}</div>`; }
}

function renderStatus(st) {
  const el = $('#statusbar'); if (!el) return;
  meterBar();
  const s = auth.current();
  const a = acc.current();
  const scope = [a.role === 'viewer' && '<span class="pill info" title="บัญชีนี้แก้ไขข้อมูลไม่ได้">👁 ดูอย่างเดียว</span>', a.floors.length && `<span class="pill info" title="เห็นเฉพาะชั้น/โซนที่รับผิดชอบ">เฉพาะ${FLOOR} ${a.floors.join(', ')}</span>`].filter(Boolean).join('');
  const mode = scope + (st.server ? '' : '<span class="pill idle" title="ข้อมูลอยู่ในเครื่องนี้เท่านั้น ตั้งค่า Google ได้ที่เมนูตั้งค่า">โหมดเครื่องเดียว (ยังไม่เชื่อม Google)</span>');
  const net = `<span class="net ${st.online ? '' : 'off'}"><i></i>${st.online ? 'ออนไลน์' : 'ออฟไลน์'}</span>`;
  const pend = st.pending && st.server ? `<span class="pill warn">รออัปโหลด ${st.pending} รายการ</span>` : (st.server ? '<span class="pill ok">ข้อมูลตรงกับ server</span>' : '');
  const btn = st.server ? (st.needAuth || (s && !s.token)
      ? `<button class="btn sm" data-reauth>เข้าสู่ระบบเพื่ออัปโหลด</button>`
      : `<button class="btn sm" data-sync ${st.syncing || !st.online ? 'disabled' : ''}>${st.syncing ? 'กำลังอัปโหลด…' : '☁️ อัปโหลด/ดึงข้อมูล'}</button>`) : '';
  const err = st.error ? `<span class="pill bad" title="${esc(st.error)}">ซิงก์ไม่สำเร็จ</span>` : '';
  el.innerHTML = `${mode}${err}${pend}${net}${btn}<button class="btn sm" data-print title="พิมพ์หน้านี้ (กระดาษ A4)">🖨️ พิมพ์หน้านี้</button>`;
  el.querySelector('[data-print]').onclick = () => printScreen();
  backupPill(el, st.server);
  el.querySelector('[data-sync]')?.addEventListener('click', () => sync.run());
  el.querySelector('[data-reauth]')?.addEventListener('click', () => openReauth(() => { sync.tokenReady(); sync.run(); renderShell(); }));
}

// เตือนเรื่องสำรองข้อมูลบนแถบสถานะ (เฉพาะผู้ที่เห็นเมนูตั้งค่า)
//   โหมดเครื่องเดียว: ไม่ได้ดาวน์โหลดไฟล์สำรองเกินจำนวนวันที่ตั้งไว้ → กดเพื่อสำรองทันที
//   โหมด server: ยังไม่ได้เปิดสำรองอัตโนมัติ หรือสำรองครั้งล่าสุดเกิน 2 วัน → ไปหน้าตั้งค่า
async function backupPill(el, server) {
  if (!auth.canSetting('backup')) return;
  let html = '', act = null;
  if (!server) {
    const age = await sec.backupAgeDays(), lim = Number(sec.cfg().remindDays) || 7;
    if (age >= lim && !db.isEmpty()) { html = `⚠️ ไม่ได้สำรองข้อมูล ${age} วัน — กดเพื่อสำรอง`; act = async () => { await sec.downloadBackup(); toast('ดาวน์โหลดไฟล์สำรองแล้ว เก็บไฟล์ไว้นอกเครื่องนี้ด้วย', 4000); renderStatus(sync.status()); }; }
  } else {
    const s = await sec.serverStatus();
    const old = s?.lastBackup ? (Date.now() - new Date(s.lastBackup).getTime()) / 864e5 : 99;
    if (s && !s.backupOn) html = '⚠️ ยังไม่ได้เปิดสำรองข้อมูลอัตโนมัติ';
    else if (s && old > 2) html = `⚠️ สำรองอัตโนมัติไม่ทำงานมา ${Math.floor(old)} วัน`;
    act = () => nav.go('settings');
  }
  el.querySelector('[data-bk]')?.remove();
  if (!html || !el.isConnected) return;
  const b = document.createElement('button'); b.className = 'pill bad pay-btn'; b.dataset.bk = '1'; b.textContent = html; b.onclick = act;
  el.prepend(b);
}

// ---------- เตือนจดมิเตอร์น้ำประปา / ไฟฟ้า ----------
// ตั้งแต่วันที่ 23 ของเดือน จนกว่าจะออกใบแจ้งหนี้ (บันทึกมิเตอร์ใหม่) ของงวดถัดไปครบทุก${UNIT}ที่มีผู้เช่า
// แสดงทุกครั้งที่เข้าโปรแกรม · กด "รับทราบ" เพื่อปิด (ปิดถึงตอนออกจากโปรแกรม/เข้าสู่ระบบใหม่)
let meterAck = '';
const METER_FROM = '2026-12-23';   // เริ่มใช้การเตือนวันนี้เป็นครั้งแรก (งวดก่อนหน้านี้ไม่เตือนย้อนหลัง)
function meterDue() {
  const P = workingPeriod(), [y, m] = P.split('-').map(Number), s = new Date(y, m - 2, 23);
  const start = `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, '0')}-23`;
  const now = new Date(), today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (today < start || today < METER_FROM) return null;
  const billed = new Set(db.all('bills').filter(b => b.period === P).map(b => b.room));
  // ผู้เช่าที่เข้าหลังวันจดรอบนี้ (วันที่ 23 เดือนก่อน) ยังไม่มีบิลงวดนี้ จึงไม่นับ
  const left = allRooms().filter(r => { const t = r.kind === 'room' && tenantOf(r.id); return t && !isJoinedRoom(r.id) && !billed.has(r.id) && !(t.since && t.since >= start); });
  return left.length ? { P, left } : null;
}
function meterBar() {
  const el = $('#meterbar'); if (!el) return;
  const d = visible().some(m => m.id === 'billing') ? meterDue() : null;
  if (!d || meterAck === d.P) { el.innerHTML = ''; return; }
  const names = d.left.map(r => r.id).join(', ');
  el.innerHTML = `<div class="meter-alert" role="alert"><span class="ma-ic">⚠️</span>
    <div class="ma-tx"><b class="blink-red">ถึงรอบจดมิเตอร์น้ำประปา / ไฟฟ้า งวด${esc(periodLabel(d.P))}</b>
    <span>ยังไม่ได้บันทึกมิเตอร์และออกใบแจ้งหนี้ ${d.left.length} ${UNIT}: ${esc(names)}</span></div>
    <button class="btn sm" data-ma-go>📝 ไปจดมิเตอร์</button><button class="btn sm pri" data-ma-ok>รับทราบ</button></div>`;
  el.querySelector('[data-ma-go]').onclick = () => nav.go('billing');
  el.querySelector('[data-ma-ok]').onclick = () => { meterAck = d.P; el.innerHTML = ''; };
}

// บันทึกไม่ได้เพราะสิทธิ์ (ดูอย่างเดียว / นอกชั้น-โซนที่รับผิดชอบ) → แจ้งผู้ใช้แทนการเงียบ
addEventListener('unhandledrejection', e => { if (e.reason?.code === 'READONLY') { e.preventDefault(); toast('🔒 ' + e.reason.message, 4000); } });

boot().catch(e => { console.error(e); $('#root').innerHTML = `<div class="boot">เปิดแอปไม่สำเร็จ: ${esc(e.message)}</div>`; });
