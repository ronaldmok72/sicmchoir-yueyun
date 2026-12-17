// 点名 / 出席率
// 每一次点名 = attendance/{日期_种类} { date, kind, title, marks: { 团员id: P|T|L|A }, names: { 团员id: 名字 } }
// 每点一个人就存那一个人（两个人一起点也不会互相盖掉）
// 章程：3 个月出席 7 次（config/attendance.need 可以改）；有到 + 迟到早退 = 出席，请假不算出席也不算缺席
import { collection, doc, setDoc, updateDoc, deleteDoc, deleteField, onSnapshot, query, where, documentId } from "https://www.gstatic.com/firebasejs/12.12.1/firebase-firestore.js";
import { db, getDocs, getDoc, history as recentDocs } from "./firebase.js";
import { litDay } from "./liturgy.js";
import { DEFAULT_TIME, slotNow, tokenOf, randomSecret, hm, PTS, markOf, scoreOf, fmtPts, autoAbsent, OFFICIAL_FROM, OFFICIAL_TXT } from "./checkin-common.js";
import { buildSessions, tally, markIn, KIND_TXT, SCOPE_PTS } from "./attendance-scope.js";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dm = s => { const [, m, d] = s.split('-'); return `${+d}/${+m}`; };
const TODAY = ymd(new Date());

const MARKS = [
  { k: 'P', label: '有到', on: 'bg-emerald-600 text-white border-emerald-600' },
  { k: 'T', label: '迟到/早退', on: 'bg-amber-500 text-white border-amber-500' },
  { k: 'L', label: '请假', on: 'bg-sky-600 text-white border-sky-600' },
  { k: 'A', label: '缺席', on: 'bg-red-600 text-white border-red-600' },
];
const KIND = { mass: '弥撒', practice: '练歌', other: '其他活动' };

let members = [];            // 现在在团的人
let nameOf = {};             // 团员id → 名字（包括已经不在团的）
let fullOf = {};             // 团员id → 全名
let rsvp = {};               // 这次点名的投票（团员在「这台弥撒」页按的会来／不来）：{ 团员id: 'Y'|'N' }
let events = {};             // 点名id → 资料
let adjusted = {};           // 这台弥撒页调整过的星期四／六练歌：rsvp/{日期}_practice 有 off 或 start／end
let extras = {};             // 这台弥撒页加的特别练习：rsvp/{日期}_other = { label, start, end }
let why = {};                // 这次点名：团员id → 请假原因（leave_reasons/{点名id}_{团员id}）
let votes = {};              // 点名id → 投票 { 团员id: 'Y'|'N' }（rsvp/{日期_种类}，按「不来」= 请假）
let rsvpAll = {};            // 点名id → rsvp 整份（off／extra 用来看这一场有没有练习）
let need = 7;                // 每 3 个月要出席几次
let unsub = null;

const evId = (date, kind) => `${date}_${kind}`;
const evKey = e => evId(e.date, e.kind);
const curId = () => evId($('r-date').value, $('r-kind').value);
const titleFor = (date, kind) => kind === 'mass' ? (litDay(date)?.name || '弥撒') : kind === 'other' && extras[evId(date, kind)]?.label || KIND[kind];

function toast(msg, bad) {
  const s = $('status');
  s.textContent = msg;
  s.classList.toggle('bg-red-600', !!bad);
  s.style.opacity = '1';
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { s.style.opacity = '0'; }, bad ? 4000 : 1200);
}

async function load() {
  const [ms, ev, cfg] = await Promise.all([
    getDocs(collection(db, 'members')),
    recentDocs('attendance'),
    getDoc(doc(db, 'config', 'attendance')).catch(() => null),
    recentDocs('rsvp').then(q => {
      rsvpAll = Object.fromEntries(q.docs.map(d => [d.id, d.data()]));
      votes = Object.fromEntries(q.docs.map(d => [d.id, d.data().votes || {}]));
      extras = Object.fromEntries(q.docs.filter(d => d.data().extra).map(d => [d.id, d.data()]));
      adjusted = Object.fromEntries(q.docs.filter(d => d.data().off || (d.data().start && !d.data().extra)).map(d => [d.id, d.data()]));
    }).catch(() => {}),
  ]);
  const all = ms.docs.map(d => ({ id: d.id, ...d.data() }));
  nameOf = Object.fromEntries(all.map(m => [m.id, m.name]));
  fullOf = Object.fromEntries(all.map(m => [m.id, m.fullName || '']));
  members = all.filter(m => m.active !== false).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  events = Object.fromEntries(ev.docs.map(d => [d.id, d.data()]));
  Object.values(events).forEach(e => Object.entries(e.names || {}).forEach(([id, n]) => { nameOf[id] ??= n; }));
  if (cfg?.exists() && cfg.data().need) need = cfg.data().need;
  $('s-need').value = need;
}

// ---------- 点名 ----------
function openEvent() {
  if (qrTimer) closeQr();
  const id = curId();
  $('r-title').textContent = titleFor($('r-date').value, $('r-kind').value) + (adjusted[id]?.off ? '（这次标记了没有练习，不用点名）' : '');
  if (unsub) unsub();
  // 别的手机同时在点，这里也会跟着更新
  unsub = onSnapshot(doc(db, 'attendance', id), s => {
    if (s.exists()) events[id] = s.data(); else delete events[id];
    renderRoll();
  }, err => console.error(err));
  rsvp = {};
  why = {};
  getDocs(query(collection(db, 'leave_reasons'), where(documentId(), '>=', id + '_'), where(documentId(), '<=', id + '_')))
    .then(q => { if (curId() !== id) return; q.docs.forEach(d => { why[d.data().member] = d.data().reason; }); renderRoll(); }).catch(() => {});
  getDoc(doc(db, 'rsvp', id)).then(s => { votes[id] = s.exists() ? s.data().votes || {} : {}; if (curId() === id) { rsvp = votes[id]; renderRoll(); } }).catch(() => {});
  renderRoll();
}

function renderRoll() {
  const e = events[curId()];
  const marks = e?.marks || {};
  const q = $('r-q').value.trim().toLowerCase();
  const people = members.concat(Object.keys(marks).filter(id => !members.some(m => m.id === id)).map(id => ({ id, name: nameOf[id] || '（已离团）', gone: true })));
  const k = p => markOf(e, p.id, rsvp[p.id]);
  const n = x => people.filter(p => k(p) === x).length;
  const none = people.filter(p => !k(p)).length;
  const autoL = people.filter(p => !marks[p.id] && rsvp[p.id] === 'N').length;
  const autoA = autoAbsent(e) ? people.filter(p => !marks[p.id] && rsvp[p.id] !== 'N').length : 0;   // 过了当天还没点 → 自动缺席
  const yes = Object.values(rsvp).filter(v => v === 'Y').length, no = Object.values(rsvp).filter(v => v === 'N').length;
  $('r-count').innerHTML = `<div class="flex flex-wrap gap-x-4 gap-y-1">
      <span>✅ 有到 <b>${n('P')}</b></span><span>⏰ 迟到/早退 <b>${n('T')}</b></span>
      <span>📝 请假 <b>${n('L')}</b>${autoL ? `<span class="text-xs text-slate-400">（${autoL} 位在 App 按了不来）</span>` : ''}</span><span>❌ 缺席 <b>${n('A')}</b>${autoA ? `<span class="text-xs text-slate-400">（${autoA} 位过了当天没点，自动算缺席）</span>` : ''}</span>
      <span class="${none ? 'text-slate-500' : 'text-emerald-600'}">${none ? `还没点 <b>${none}</b> 人（过了当天午夜还没点，自动算缺席）` : autoA ? '✓ 这次已结算' : '✓ 全部点完了'}</span>
    </div>
    ${yes + no ? `<div class="text-xs text-slate-600 mt-1">🗳️ App 投票：🙋 说会来 <b>${yes}</b>　🙅 说不来 <b>${no}</b>（名字旁边有标）</div>` : ''}
    <div class="text-xs text-slate-400 mt-1">点一下就存好了，再点一次同一个就取消。扫 QR 的会自动点好；在「这台弥撒」按了不来的，自动算请假（后来真的到了，以实际出席为准）；过了当天午夜（马来西亚时间）还没点的，自动算缺席；手动点过的不会被盖掉。</div>
    <div class="text-[11px] text-slate-400 mt-0.5">积分：有到 1 · 迟到/早退 0.8（扫码的照实际：各扣 0.2）· 只签到没签退 0.5 · 请假 0.1 · 缺席 0</div>`;
  $('r-list').innerHTML = people.filter(p => !q || `${p.name} ${p.fullName || ''}`.toLowerCase().includes(q)).map(p => `
    <div class="flex flex-wrap items-center gap-2 px-3 py-2.5">
      <div class="flex-1 min-w-[6rem] text-sm">
        <span class="font-semibold">${esc(p.name)}</span>
        ${p.fullName && p.fullName !== p.name ? `<span class="text-xs text-slate-400 ml-1">${esc(p.fullName)}</span>` : ''}
        ${p.gone ? '<span class="text-xs text-slate-400 ml-1">不在名单了</span>' : ''}
        ${rsvp[p.id] === 'Y' ? '<span class="text-xs text-emerald-700 ml-1">🙋 说会来</span>' : rsvp[p.id] === 'N' ? `<span class="text-xs text-sky-700 ml-1">🙅 说不来${marks[p.id] ? '' : '（算请假）'}${why[p.id] ? `：${esc(why[p.id])}` : ''}</span>` : ''}
        ${!marks[p.id] && rsvp[p.id] !== 'N' && k(p) === 'A' ? '<span class="text-xs text-red-500 ml-1">❌ 过了当天没点（自动缺席）</span>' : ''}
        ${k(p) ? `<span class="text-xs text-slate-400 ml-1">${fmtPts(scoreOf(e, p.id, rsvp[p.id]))} 分</span>` : ''}
        ${e?.times?.[p.id] ? `<div class="text-[11px] text-slate-400">📱 ${e.times[p.id].in ? `到 ${hm(e.times[p.id].in)}` : '<span class="text-amber-600">没签到</span>'}${e.times[p.id].out ? ` · 走 ${hm(e.times[p.id].out)}` : ' · <span class="text-amber-600">还没签退</span>'}</div>` : ''}
      </div>
      <div class="flex gap-1">
        ${MARKS.map(m => `<button data-id="${esc(p.id)}" data-mark="${m.k}" class="px-2 py-1 text-xs rounded-lg border ${marks[p.id] === m.k ? m.on : 'border-slate-200 text-slate-500 hover:bg-slate-50'}">${m.label}</button>`).join('')}
      </div>
    </div>`).join('') || '<div class="p-4 text-sm text-slate-400">名单是空的，先去「团员名单」加人。</div>';
  $('r-del').classList.toggle('hidden', !e);
  $('r-qr').classList.toggle('hidden', $('r-date').value !== TODAY || $('r-kind').value === 'mass');   // 弥撒不用扫码签到（只用「会来」排座位）
  renderRecent();
  renderQrCount();
}

function renderRecent() {
  const list = Object.entries(events).sort((a, b) => b[1].date.localeCompare(a[1].date)).slice(0, 8);
  const cur = curId();
  $('r-recent').innerHTML = list.length ? '<span class="text-xs text-slate-400 self-center">点过的：</span>' + list.map(([id, e]) => `
    <button data-ev="${esc(id)}" class="px-2 py-1 text-xs rounded-lg border ${id === cur ? 'border-indigo-400 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}">${dm(e.date)} ${esc(KIND[e.kind] || '')}</button>`).join('') : '';
}

const base = () => {
  const date = $('r-date').value, kind = $('r-kind').value;
  return { date, kind, title: titleFor(date, kind), updatedAt: new Date().toISOString() };
};

async function mark(id, k) {
  const ref = doc(db, 'attendance', curId());
  const e = events[curId()];
  const off = e?.marks?.[id] === k;
  // 先在画面上改好，再存
  events[curId()] = { ...(e || base()), marks: { ...(e?.marks || {}), [id]: off ? undefined : k }, pts: { ...(e?.pts || {}), [id]: off ? undefined : PTS[k] } };
  if (off) { delete events[curId()].marks[id]; delete events[curId()].pts[id]; }
  renderRoll();
  try {
    if (off) await updateDoc(ref, { [`marks.${id}`]: deleteField(), [`pts.${id}`]: deleteField(), updatedAt: new Date().toISOString() });
    else await setDoc(ref, { ...base(), marks: { [id]: k }, pts: { [id]: PTS[k] }, names: { [id]: nameOf[id] || '' } }, { merge: true });
    toast('✓ 存好了');
  } catch (err) { console.error(err); toast('❌ 没存到，检查网络再点一次', true); }
}

$('r-list').addEventListener('click', e => {
  const b = e.target.closest('button[data-mark]');
  if (b) mark(b.dataset.id, b.dataset.mark);
});
$('r-recent').addEventListener('click', e => {
  const b = e.target.closest('button[data-ev]'); if (!b) return;
  const ev = events[b.dataset.ev];
  $('r-date').value = ev.date; $('r-kind').value = ev.kind;
  openEvent();
});
$('r-date').addEventListener('change', () => {
  const d = $('r-date').value; if (!d) return;
  if (!events[curId()]) $('r-kind').value = new Date(d + 'T00:00').getDay() === 0 ? 'mass' : 'practice';
  openEvent();
});
$('r-kind').addEventListener('change', openEvent);
$('r-q').addEventListener('input', renderRoll);

$('r-rest').addEventListener('click', async () => {
  const marks = events[curId()]?.marks || {};
  const rest = members.filter(m => !marks[m.id]);
  if (!rest.length) return toast('全部都点了');
  const kOf = m => rsvp[m.id] === 'N' ? 'L' : 'A';   // 在 App 按了不来 → 请假
  const lv = rest.filter(m => kOf(m) === 'L'), ab = rest.filter(m => kOf(m) === 'A');
  if (!confirm(`还没点的 ${rest.length} 个人：\n${ab.length ? `\n❌ 算缺席（${ab.length}）：${ab.map(m => m.name).join('、')}\n` : ''}${lv.length ? `\n📝 在 App 按了不来，算请假（${lv.length}）：${lv.map(m => m.name).join('、')}\n` : ''}\n确定？（别的请假要先点「请假」）`)) return;
  try {
    await setDoc(doc(db, 'attendance', curId()), {
      ...base(),
      marks: Object.fromEntries(rest.map(m => [m.id, kOf(m)])),
      pts: Object.fromEntries(rest.map(m => [m.id, PTS[kOf(m)]])),
      names: Object.fromEntries(rest.map(m => [m.id, m.name])),
    }, { merge: true });
    toast('✓ 存好了');
  } catch (err) { console.error(err); toast('❌ 没存到，检查网络', true); }
});

$('r-del').addEventListener('click', async () => {
  const e = events[curId()]; if (!e) return;
  if (!confirm(`删掉 ${dm(e.date)}「${e.title}」这一次的点名？出席率会少算这一次。`)) return;
  try { await deleteDoc(doc(db, 'attendance', curId())); toast('删掉了'); }
  catch (err) { console.error(err); toast('❌ 删不到，检查网络', true); }
});

// ---------- 现场 QR 签到 ----------
// 开 QR 时这一次的点名还没有 qr 密码就生一个，开始/结束时间照种类先填好（练歌 8pm–10.30pm：8.30pm 后到算迟到、10pm 前走算早退）
let qrTimer = null, qrObj = null;
async function openQr() {
  const id = curId(), e = events[id];
  const x = extras[id];   // 特别练习：用加的时候填的时间
  // 改过时间的练歌：跟平常一样前后各留半小时
  const moved = adjusted[id]?.start;
  const shift = (t, n) => { const [h, m] = t.split(':').map(Number), v = h * 60 + m + n; return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`; };
  const [ds, de] = x ? [x.start || '', x.end || ''] : moved ? [shift(adjusted[id].start, 30), shift(adjusted[id].end, -30)] : DEFAULT_TIME[$('r-kind').value] || ['', ''];
  const patch = { ...base() };
  if (!e?.qr) patch.qr = randomSecret();
  if (e?.start === undefined) patch.start = ds;
  if (e?.end === undefined) patch.end = de;
  try { await setDoc(doc(db, 'attendance', id), patch, { merge: true }); }
  catch (err) { console.error(err); return toast('❌ 开不到，检查网络', true); }
  events[id] = { ...(events[id] || {}), ...patch, marks: events[id]?.marks || {} };
  $('qr-title').textContent = `${dm($('r-date').value)} ${titleFor($('r-date').value, $('r-kind').value)}`;
  $('qr-start').value = events[id].start || '';
  $('qr-end').value = events[id].end || '';
  $('qr-box').classList.remove('hidden');
  try { await navigator.wakeLock?.request('screen'); } catch { /* 没关系 */ }
  drawQr();
  clearInterval(qrTimer);
  qrTimer = setInterval(drawQr, 1000);
  renderQrCount();
}
let lastSlot = null;
async function drawQr() {
  const e = events[curId()];
  const slot = slotNow();
  if (!e?.qr || slot === lastSlot) return;
  lastSlot = slot;
  const url = `${location.origin}/checkin.html?e=${encodeURIComponent(curId())}&k=${slot}.${await tokenOf(e.qr, slot)}`;
  const size = Math.max(200, Math.min(innerWidth - 64, innerHeight - 340, 440));
  if (!qrObj || qrObj._size !== size) {
    $('qr').innerHTML = '';
    qrObj = new QRCode($('qr'), { text: url, width: size, height: size, correctLevel: QRCode.CorrectLevel.M });
    qrObj._size = size;
  } else qrObj.makeCode(url);
}
function closeQr() {
  clearInterval(qrTimer); qrTimer = null; lastSlot = null;
  $('qr-box').classList.add('hidden');
}
function renderQrCount() {
  if ($('qr-box').classList.contains('hidden')) return;
  const e = events[curId()] || {};
  const t = Object.entries(e.times || {});
  const ins = t.filter(([, x]) => x.in).sort((a, b) => b[1].in.localeCompare(a[1].in));
  const outs = t.filter(([, x]) => x.out).length;
  $('qr-count').innerHTML = `已签到 <b class="text-lg">${ins.length}</b> 人${outs ? `　·　签退 <b>${outs}</b> 人` : ''}`;
  $('qr-recent').textContent = ins.length ? '刚到：' + ins.slice(0, 8).map(([id, x]) => `${nameOf[id] || e.names?.[id] || '?'} ${hm(x.in)}${e.marks?.[id] === 'T' ? '⏰' : ''}`).join('、') : '';
}
$('r-qr').addEventListener('click', openQr);
$('qr-close').addEventListener('click', closeQr);
['start', 'end'].forEach(k => $('qr-' + k).addEventListener('change', async () => {
  try { await updateDoc(doc(db, 'attendance', curId()), { [k]: $('qr-' + k).value, updatedAt: new Date().toISOString() }); toast('✓ 时间改好了'); }
  catch (err) { console.error(err); toast('❌ 没存到', true); }
}));
window.addEventListener('resize', () => { if (qrTimer) { qrObj = null; lastSlot = null; drawQr(); } });

// ---------- 出席率 ----------
// 口径（2026-12-16 Ronald 定，写在 attendance-scope.js）：
//   算弥撒 + 练歌；有点名的场次以点名为准，没被点到名的人算进分母、当缺席；
//   没有点名的场次（弥撒一向只按「会来／不来」）以投票为准；一场记录都没有的不算进分母，另外列出来提醒补点名。
// 每一段时间：from–to，要几个「3 个月」（算要出席几次）
function periods() {
  const now = new Date();
  const back = m => { const d = new Date(now); d.setMonth(d.getMonth() - m); return ymd(d); };
  const y = now.getFullYear();
  // 次数可以叠加：3 个月 7 次 → 一年 28 次（够了可以提名、晋升）
  const list = [
    { key: 'y', label: `今年 ${y}`, from: `${y}-01-01`, to: `${y}-12-31`, q: 4 },
    { key: 'r3', label: '最近 3 个月', from: back(3), to: TODAY, q: 1 },
    { key: 'r12', label: '最近 12 个月', from: back(12), to: TODAY, q: 4 },
  ];
  // 有点名或有人投票的每一季
  const qs = new Set([...Object.values(events), ...Object.values(rsvpAll)].filter(e => e?.date).map(e => `${e.date.slice(0, 4)}-${Math.floor((+e.date.slice(5, 7) - 1) / 3) + 1}`));
  qs.add(`${now.getFullYear()}-${Math.floor(now.getMonth() / 3) + 1}`);
  [...qs].sort().reverse().forEach(k => {
    const [y, n] = k.split('-').map(Number);
    const m1 = (n - 1) * 3 + 1;
    list.push({ key: 'q' + k, label: `${y} 年第 ${n} 季（${m1}–${m1 + 2} 月）`, from: `${y}-${String(m1).padStart(2, '0')}-01`, to: `${y}-${String(m1 + 2).padStart(2, '0')}-31`, q: 1 });
  });
  list.push({ key: 'all', label: TODAY >= OFFICIAL_FROM ? `全部（${OFFICIAL_FROM.slice(0, 4)} 年起）` : '全部', from: '0000', to: '9999', q: 0 });
  // 正式开始算以后：之前试行的不算进去
  if (TODAY < OFFICIAL_FROM) return list;
  return list.filter(p => p.to >= OFFICIAL_FROM).map(p => ({ ...p, from: p.from < OFFICIAL_FROM ? OFFICIAL_FROM : p.from }));
}

function renderPeriods() {
  const keep = $('s-period').value || 'y';
  $('s-period').innerHTML = periods().map(p => `<option value="${p.key}">${esc(p.label)}</option>`).join('');
  $('s-period').value = periods().some(p => p.key === keep) ? keep : 'y';
}

let lastStats = null;
function renderStats() {
  const p = periods().find(x => x.key === $('s-period').value) || periods()[0];
  const kind = 'practice';   // 2026-12-16 20:27 Ronald：只算练歌，弥撒不用算
  const { sessions, skipped, cancelled, pending } = buildSessions({ events, votes, rsvp: rsvpAll, from: p.from, to: p.to, today: TODAY, kind });
  const want = p.q ? need * p.q : 0;
  const active = new Set(members.map(m => m.id));
  const ids = new Set(active);
  sessions.forEach(s => Object.keys(s.ev?.marks || {}).forEach(id => ids.add(id)));
  const rows = tally(sessions, [...ids], nameOf, active)
    .map(r => ({ ...r, ok: want ? r.score >= want : null }))
    .filter(r => !r.gone || r.att + r.c.L + r.c.A);
  // 出席最多的排最前面（看谁最活跃）；一次都没出席的收在最后一行
  rows.sort((a, b) => b.score - a.score || b.att - a.att || a.name.localeCompare(b.name, 'zh'));
  const came = rows.filter(r => r.att), zero = rows.filter(r => !r.att);
  const okN = rows.filter(r => r.ok).length;
  const top = came.length ? came.filter(r => r.score === came[0].score).map(r => r.name) : [];
  const rank = r => came.findIndex(x => x.score === r.score) + 1;   // 一样多分的同一名
  const nRoll = sessions.filter(s => s.rolled).length;
  const onlyVote = sessions.filter(s => !s.rolled);   // 只有投票、没点名的练歌场次
  const first = sessions[0]?.date;

  $('s-head').innerHTML = !sessions.length
    ? '<div class="text-slate-500">这段时间还没有该算的场次。</div>'
    : `<div class="font-semibold text-base">🏆 积分最高${came.length ? `（${fmtPts(came[0].score)} 分${came[0].score === sessions.length ? '，全勤' : ''}）` : ''}：${top.map(esc).join('、') || '—'}</div>
       <div class="text-slate-600">这段时间算 <b>${sessions.length}</b> 场练歌${nRoll < sessions.length ? `（${nRoll} 场有点名，${sessions.length - nRoll} 场只有投票）` : '（都有点名）'}，<b>${came.length}</b> 人有来过。</div>
       ${want ? `<div class="text-slate-600">${okN ? `✅ <b>${okN}</b> 人已经够 ${want} 分。` : ''}${p.q >= 4 ? `一年积分 <b>${want}</b> 分就可以提名、晋升` : `这段时间要 <b>${want}</b> 分`}（每 3 个月 ${need} 分，会一直累积上去）。</div>` : ''}
       <div class="text-xs text-slate-500">口径：只算练歌（弥撒不算）；点了名没被点到的人算进分母、当缺席（按了不来算请假）；只有投票没点名的场次按 App 的「会来／不来」算（会来=出席、不来=请假、没投=缺席）；取消的场次不算。</div>
       ${onlyVote.length ? `<div class="text-xs text-amber-700">⚠️ 这几场只有投票、没有点名，按会来／不来算：${onlyVote.map(s => dm(s.date)).join('、')}</div>` : ''}
       ${pending.length ? `<div class="text-xs text-slate-400">⏳ 今天（${pending.map(s => dm(s.date)).join('、')}）还没点名，明天才算。</div>` : ''}
       ${cancelled.length ? `<div class="text-xs text-amber-700">⚠️ 已取消，不算：${cancelled.map(s => `${dm(s.date)} ${esc(s.why || '已取消')}`).join('、')}</div>` : ''}
       ${skipped.length ? `<div class="text-xs text-amber-700">⚠️ 这几场没有点名也没有投票，没算进分母：${skipped.map(s => `${dm(s.date)} ${esc(s.title || KIND_TXT[s.kind])}`).join('、')}（补了点名就会算进来）</div>` : ''}
       <div class="text-xs text-slate-400">积分：完整出席 1 · 迟到、早退各扣 0.2 · 只签到没签退 0.5 · 请假 0.1（在 App 按不来也算）· 缺席 0</div>
       ${first && first > p.from && p.key !== 'all' ? `<div class="text-xs text-slate-400">记录从 ${dm(first)} 才开始，之前的没算进来，次数会慢慢累积。</div>` : ''}`;
  if (TODAY < OFFICIAL_FROM) $('s-head').insertAdjacentHTML('afterbegin', `<div class="rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1.5 text-xs">🧪 试行中：出席率 ${OFFICIAL_TXT}起正式计算，现在的数字只供参考，不作准。</div>`);

  $('s-list').innerHTML = sessions.length ? came.map(r => `
    <div class="flex items-center gap-3 px-3.5 py-2.5">
      <div class="w-6 shrink-0 text-center text-xs ${rank(r) <= 3 ? 'font-semibold text-amber-600' : 'text-slate-400'}">${rank(r)}</div>
      <div class="flex-1 min-w-0">
        <div class="font-semibold">${esc(r.name)}${r.ok ? ' <span class="text-xs font-normal text-emerald-600">✅ 够 ' + want + ' 分</span>' : ''}${r.gone ? ' <span class="text-xs font-normal text-slate-400">不在名单了</span>' : ''}</div>
        ${want ? `<div class="mt-1 h-1.5 rounded-full bg-slate-100 overflow-hidden"><div class="h-full rounded-full ${r.ok ? 'bg-emerald-500' : 'bg-indigo-400'}" style="width:${Math.min(100, r.score / want * 100)}%"></div></div>` : ''}
        <div class="text-xs text-slate-500 mt-0.5">出席 ${r.att} 次${r.c.T ? `（迟到/早退 ${r.c.T}）` : ''} · 请假 ${r.c.L} · 缺席 ${r.c.A}${r.c.miss ? `（${r.c.miss} 次点了名没点到）` : ''}</div>
      </div>
      <div class="text-right shrink-0">
        <div class="font-semibold">${fmtPts(r.score)}${want ? `<span class="text-xs font-normal text-slate-400"> / ${want}</span>` : ''} 分</div>
        <div class="text-xs text-slate-400">出席 ${r.pct}%</div>
      </div>
    </div>`).join('') + (zero.length ? `
    <div class="px-3.5 py-2.5 text-xs text-slate-400 leading-relaxed">这段时间还没出席记录（${zero.length} 位）：${zero.map(r => esc(r.name)).join('、')}</div>` : '') : '';
  lastStats = { p, sessions, skipped, cancelled, rows: came, zero, want, kind };
}

$('s-period').addEventListener('change', renderStats);
$('s-need').addEventListener('change', async () => {
  const v = Math.round(+$('s-need').value);
  if (!(v >= 1)) { $('s-need').value = need; return; }
  need = v;
  renderStats();
  try { await setDoc(doc(db, 'config', 'attendance'), { need, updatedAt: new Date().toISOString() }, { merge: true }); toast('✓ 标准改好了'); }
  catch (err) { console.error(err); toast('❌ 没存到', true); }
});

// 这一场这个人怎么算的（CSV 每一格用）
const WORD = { P: '有到', T: '迟到/早退', L: '请假', A: '缺席' };
function cellOf(r, s) {
  const k = markIn(s, r.id);
  const marked = !!s.ev?.marks?.[r.id];
  const v = s.votes?.[r.id];
  const note = marked ? '' : s.rolled ? '（点了名没点到）' : v === 'Y' ? '（App 会来）' : v === 'N' ? '（App 不来）' : '（没投票）';
  const sc = marked && s.ev?.pts && r.id in s.ev.pts ? s.ev.pts[r.id] : SCOPE_PTS[k];
  return `${WORD[k]}${note} ${fmtPts(sc)}`;
}

$('s-copy').addEventListener('click', async () => {
  const s = lastStats; if (!s?.sessions.length) return;
  let t = `📊 *乐韵歌咏团出席率（只算练歌）*\n${s.p.label}（${dm(s.sessions[0].date)}–${dm(s.sessions.at(-1).date)}），算 ${s.sessions.length} 场`;
  if (TODAY < OFFICIAL_FROM) t += `\n（试行中，${OFFICIAL_TXT}起正式计算，现在的数字不作准）`;
  t += `\n\n🏆 积分（出席次数）：\n${s.rows.map(r => `${s.rows.findIndex(x => x.score === r.score) + 1}. ${r.name} ${fmtPts(r.score)} 分（${r.att}/${r.sessions.length}，${r.pct}%）${r.ok ? ' ✅' : ''}`).join('\n')}`;
  if (s.want) t += `\n\n✅ = 已经够 ${s.want} 分${s.p.q >= 4 ? '（一年 ' + s.want + ' 分可以提名、晋升）' : ''}`;
  t += `\n\n口径：只算练歌｜点了名没点到算缺席｜只有投票的场次按 App 会来／不来算｜取消的场次不算`;
  t += `\n积分：完整出席 1｜迟到、早退各扣 0.2｜只签到没签退 0.5｜请假 0.1｜缺席 0`;
  try { await navigator.clipboard.writeText(t); toast('✓ 复制了，去 WhatsApp 贴上'); }
  catch { prompt('复制这段：', t); }
});

// 下载 CSV（Excel、Google Sheet 都打得开）：一人一行，前面是总数，后面每一场一格
$('s-csv').addEventListener('click', () => {
  const s = lastStats; if (!s?.sessions.length) return;
  const cell = v => { const t = String(v ?? ''); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const head = ['名字', '全名', '积分', '出席次数', '出席率%', '有到', '迟到/早退', '请假', '缺席', '其中点了名没点到', ...(s.want ? [`够 ${s.want} 次`] : []),
    ...s.sessions.map(e => `${e.date} ${KIND_TXT[e.kind] || ''}${e.rolled ? '' : '（没点名）'}`)];
  const body = s.rows.concat(s.zero).map(r => [r.name, fullOf[r.id] || '', r.score, r.att, r.pct, r.c.P, r.c.T, r.c.L, r.c.A, r.c.miss,
    ...(s.want ? [r.ok ? '✅' : ''] : []), ...s.sessions.map(e => cellOf(r, e))]);
  if (s.cancelled?.length) body.push([`⚠️ 已取消，不算：${s.cancelled.map(e => `${e.date} ${KIND_TXT[e.kind] || ''}（${e.why || '已取消'}）`).join('；')}`]);
  if (s.skipped.length) body.push([`⚠️ 没算进分母（没有点名也没有投票）：${s.skipped.map(e => `${e.date} ${KIND_TXT[e.kind] || ''}`).join('；')}`]);
  const csv = '\ufeff' + [head, ...body].map(row => row.map(cell).join(',')).join('\r\n');   // 前面加 BOM，Excel 打开中文才不会乱码
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `乐韵出席_${s.sessions[0].date}_到_${s.sessions.at(-1).date}${s.kind ? '_' + KIND_TXT[s.kind] : ''}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('✓ 下载了，用 Excel 或 Google Sheet 打开');
});

// ---------- 切换 ----------
function tab(name) {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('bg-white', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('shadow-sm', b.dataset.tab === name));
  $('tab-roll').classList.toggle('hidden', name !== 'roll');
  $('tab-stats').classList.toggle('hidden', name !== 'stats');
  if (name === 'stats') { renderPeriods(); renderStats(); }
  try { sessionStorage.setItem('attTab', name); } catch { /* 没关系 */ }
}
document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => tab(b.dataset.tab)));

load().then(() => {
  // 从「这台弥撒」按「📋 点名」来：?d=2026-10-25&k=mass → 直接开那一次
  const qs = new URLSearchParams(location.search);
  const wantD = (qs.get('d') || '').match(/^\d{4}-\d{2}-\d{2}$/)?.[0];
  const d = wantD || TODAY;
  $('r-date').value = d;
  $('r-kind').value = ['mass', 'practice', 'other'].includes(qs.get('k')) ? qs.get('k') : new Date(d + 'T00:00').getDay() === 0 ? 'mass' : 'practice';
  openEvent();
  let t = 'roll';
  try { t = wantD ? 'roll' : sessionStorage.getItem('attTab') || 'roll'; } catch { /* 没关系 */ }
  tab(t);
}).catch(err => { console.error(err); toast('读取失败：' + (err.code || err.message), true); });
