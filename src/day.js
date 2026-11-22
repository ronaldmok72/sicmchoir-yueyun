// 这台弥撒：一天的所有东西放在一页——唱什么歌、谁指挥／答唱咏／弹琴、谁坐哪里、要带哪件披肩
// 团员打开就看得到；指挥（输过密码）还会看到「还要处理的」，点一下跳去那一页改
// 资料都是排歌页、职务表、座位表存的（masses / duties / seatings / members），这里只读
// 这里会写的只有两样：团员投票会不会来（rsvp/{日期_practice|mass}）、合照（photos/{日期 或 婚礼id}，相片本身放 Cloudinary）
import { collection, doc, setDoc, updateDoc, deleteField, arrayUnion, deleteDoc, query, where, documentId, getDocsFromCache } from "https://www.gstatic.com/firebasejs/12.12.1/firebase-firestore.js";
import { db, getDocs, getDoc, resetAt } from "./firebase.js";
import { customSongs, cachedSongs } from "./song-cache.js";
import { litDay, tidyTitle } from "./liturgy.js";
import { waTitle, ORDINARY, massSetOf, PROPER_KEYS } from "./mass-common.js";
import { loadNotices, noticeHtml } from "./notices-common.js";
import { timeText, findMember, roleZh } from "./weddings-common.js";
import { CECILIA, bookName, loadPrayer } from "./prayer-common.js";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 点歌名 → 歌单目录的看谱（跟乐谱一样的操作），左右滑只在这一台的歌里换；没有歌 id 的才直接开图
const scoreLink = (x, ids) => esc(x.id ? `songs.html?ids=${[...new Set(ids)].map(encodeURIComponent).join(',')}#${encodeURIComponent(x.id)}` : x.imageUrl);
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const TODAY = iso(new Date());
const md = date => `${Number(date.slice(8))}/${Number(date.slice(5, 7))}`;
const week = date => '日一二三四五六'[new Date(date + 'T12:00').getDay()];
const staff = () => !!window.sicStaff?.isStaff();
const splitNames = v => String(v || '').split(/[\/、,，&]+/).map(s => s.trim()).filter(Boolean);

const ROLES = [['conductor', '指挥'], ['cantor', '答唱咏'], ['piano', '钢琴'], ['organ', '风琴'], ['guitar', '吉他'], ['drums', '鼓手']];
const NEEDED = ['conductor', 'cantor', 'piano', 'organ'];          // 每台都要有人
const STAGE = ['conductor', 'piano', 'organ', 'guitar', 'drums'];   // 在台前，不坐歌咏团座位
const MUST_SONG = ['entrance', 'offertory', 'communion', 'recessional'];
const MUST_ORD = ['kyrie', 'alleluia', 'sanctus', 'agnus'];
const LABEL = { entrance: '进堂咏', psalm: '答唱咏', offertory: '奉献咏', communion: '领主咏', thanks: '谢主咏', recessional: '礼成咏', kyrie: '垂怜曲', alleluia: '福音前欢呼', sanctus: '圣圣圣', agnus: '羔羊颂' };

let masses = {}, duties = {}, seatings = {}, members = {};
let notices = [], songTitles = {};
let specials = {};   // 婚礼 { 日期: [几台] }：排歌页 masses 里有 kind 的
let wseats = {};     // 婚礼的座位表 seatings/{日期_时间}
let memberList = [];
let reasons = {};    // leave_reasons/{那一格}_{团员id}：{ reason }；只有点名负责人和本人读得到
let reasonsFor = ''; // 读过哪一天、谁的请假原因
let leaveFor = null; // 正在写请假原因的那一格
let rsvps = {};      // rsvp/{日期_kind}：{ votes: { 团员id: 'Y'|'N' }, names }
let photos = {};     // photos/{日期 或 婚礼id}：{ items: [{ url, by, at }] }
let date = null;
window.sicNavDate = () => date;   // 菜单去排歌／职务表／座位表时带着这个日期
let me = '';
try { me = localStorage.getItem('sicMyName') || ''; } catch { /* 没关系 */ }

// 团员名单（七十几人，读一次 = 75 次读取）：一般团员的手机记 6 小时，来回开这一页不用每次整份重读；
// 管理的人（输过后台密码）每次都读最新的，改了披肩／名字马上看得到
const MEMBERS_KEY = 'sicMembersCache';
async function loadMembers(fromCache) {
  if (fromCache || !window.sicStaff?.isStaff()) {
    try {
      const c = JSON.parse(localStorage.getItem(MEMBERS_KEY) || 'null');
      if (c && (fromCache || Date.now() - c.at < 6 * 3600e3)) return c.list;
    } catch { /* 没关系 */ }
    if (fromCache) return [];
  }
  const list = (await getDocs(collection(db, 'members')).catch(() => ({ docs: [] }))).docs.map(d => d.data());
  try { if (list.length) localStorage.setItem(MEMBERS_KEY, JSON.stringify({ at: Date.now(), list })); } catch { /* 手机存满了：下次再读 */ }
  return list;
}

// 打开时：先用手机上次记着的马上画出来（不用等网络），再读最新的重画一次
// fromCache = true：只拿手机记着的；手机还没记过 → 回 false，等网络那一次
async function load(fromCache) {
  // 排歌、职务、座位、会来／请假、合照一直累积：只读最近 45 天以后的（每一份的 id 都是日期开头），省读取次数
  // 首页是大家每次打开 App 第一个看到的页，以前整个读，免费额度一天就用完
  const cut = new Date(TODAY + 'T12:00'); cut.setDate(cut.getDate() - 45);
  const want = new URLSearchParams(location.search).get('d');
  const from = want && want < iso(cut) ? want : iso(cut);   // 特地看以前的某一天：从那天读起
  // 每一样最多等 15 秒（额度用完时有些手机会一直等）；读不到的记下来
  let failed = 0;
  const within = p => fromCache ? p : Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 15e3))]);
  const get = c => within((fromCache ? getDocsFromCache : getDocs)(query(collection(db, c), where(documentId(), '>=', from)))).then(s => { if (!fromCache && s.metadata?.fromCache && s.empty) failed++; return s; }).catch(() => { failed++; return { docs: [] }; });
  const [[ma, du, se, rv, ph], cs, mb, nt] = await Promise.all([
    Promise.all(['masses', 'duties', 'seatings', 'rsvp', 'photos'].map(get)),
    fromCache ? cachedSongs() : within(customSongs(db)).catch(() => cachedSongs()),
    within(loadMembers(fromCache)).catch(() => loadMembers(true)),
    within(loadNotices(db, fromCache)).catch(() => loadNotices(db, true)).catch(() => ({ active: [] })),
  ]);
  if (fromCache && !ma.docs.length) return false;
  // 手机没记过、资料库又读不到：讲清楚，不要一直「读取中…」或显示一页空的
  if (!fromCache && failed && !ma.docs.length) {
    if (date) return true;   // 已经用手机记着的画好了，留着
    const box = $('loading');
    box.innerHTML = `<div class="text-slate-700 font-semibold">现在读不到资料</div>
      <div class="mt-1">今天免费的读取次数可能用完了（${resetAt()}恢复），或者网络不好。</div>
      <div class="mt-1">可以先按右上角「🎼 看乐谱」。</div>
      <button type="button" class="mt-3 px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold">再试一次</button>`;
    box.querySelector('button').onclick = () => { box.textContent = '读取中…'; load().catch(err => { console.error(err); box.textContent = '读取失败：' + (err.code || err.message); }); };
    return false;
  }
  rsvps = Object.fromEntries(rv.docs.map(d => [d.id, d.data()]));
  photos = Object.fromEntries(ph.docs.map(d => [d.id, d.data()]));
  notices = nt.active;
  const all = ma.docs.map(d => ({ id: d.id, ...d.data() }));
  masses = Object.fromEntries(all.filter(m => !m.kind).map(m => [m.date || m.id, m]));
  specials = {};
  all.filter(m => m.kind).sort((a, b) => (a.time || '').localeCompare(b.time || '')).forEach(w => (specials[w.date] ||= []).push(w));
  // 歌名以曲库为准（改过名的歌显示新名字）
  const title = songTitles = Object.fromEntries(cs.map(s => [s.id, s.title]));
  Object.values(masses).forEach(m => (m.slots || []).forEach(sl => (sl.songs || []).forEach(x => { if (title[x.id]) x.title = title[x.id]; })));
  duties = Object.fromEntries(du.docs.map(d => [d.id, d.data()]));
  seatings = Object.fromEntries(se.docs.filter(d => !d.id.includes('_')).map(d => [d.id, d.data()]));
  wseats = Object.fromEntries(se.docs.filter(d => d.id.includes('_')).map(d => [d.id, d.data()]));
  members = Object.fromEntries(mb.filter(m => m.active !== false).map(m => [m.name.toLowerCase(), m]));
  memberList = Object.values(members);
  Object.values(specials).flat().forEach(w => (w.slots || []).forEach(sl => (sl.songs || []).forEach(x => { if (title[x.id]) x.title = title[x.id]; })));
  const list = dates();
  // 已经画过（先用手机记着的）而且他点了别天 → 留在那天
  date = date && list.includes(date) ? date : list.includes(want) ? want : (list.find(d => d >= TODAY) || list.at(-1));
  $('loading').classList.add('hidden');
  $('day').classList.remove('hidden');
  render();
  if (!fromCache && !failed) try { localStorage.setItem(FRESH, String(Date.now())); } catch { /* 没关系 */ }
  return true;
}
// 3 分钟内刚读过最新的（例如看完谱又回来）：直接用手机记着的，不再整页重读——弥撒前后大家进进出出，这样省很多读取次数
const FRESH = 'sicDayAt';
const justRead = () => { try { return Date.now() - (+localStorage.getItem(FRESH) || 0) < 3 * 60e3; } catch { return false; } };

// 可以看的日期：最近过去的一个主日 + 接下来有排东西的 + 接下来 8 个主日
function dates() {
  const set = new Set();
  [masses, duties, seatings, specials].forEach(o => Object.keys(o).filter(d => d >= TODAY).forEach(d => set.add(d)));
  const s = new Date(TODAY + 'T12:00');
  s.setDate(s.getDate() + (7 - s.getDay()) % 7);
  for (let i = 0; i < 8; i++, s.setDate(s.getDate() + 7)) set.add(iso(s));
  const past = Object.keys(masses).concat(Object.keys(seatings)).filter(d => d < TODAY).sort().at(-1);
  if (past) set.add(past);
  const want = new URLSearchParams(location.search).get('d');
  if (/^\d{4}-\d{2}-\d{2}$/.test(want || '')) set.add(want);
  // 太远的（三个月后）先不列，免得一长串
  const far = new Date(TODAY + 'T12:00'); far.setDate(far.getDate() + 92);
  return [...set].filter(d => d <= iso(far) || d === want).sort();
}
// 只有婚礼弥撒的那天（星期六）：不算主日，不用排座位、职务表
const onlySpecial = d => !!specials[d]?.length && !masses[d] && !duties[d] && !seatings[d];
const titleOf = d => onlySpecial(d) ? specials[d].map(w => `💒 ${timeText(w.time)}`).join(' ') : tidyTitle(masses[d]?.title || duties[d]?.title || litDay(d).name);

// ───────── 还要处理的（指挥才看到）─────────
// level: red = 一定要处理；wait = 还没做完
function issues(d) {
  const out = [];
  const m = masses[d], du = duties[d] || {}, se = seatings[d];
  const go = (page, label) => ({ href: `${page}?d=${d}`, label });
  if (!m) out.push({ level: 'red', text: '还没排歌', ...go('mass.html', '去排歌') });
  else {
    const slot = k => (m.slots || []).find(s => s.key === k);
    const missing = (m.slots || []).flatMap(s => s.songs.filter(x => x.missing).map(x => `${s.label}「${waTitle(x.title)}」`));
    if (missing.length) out.push({ level: 'red', text: `⚠ 还没有谱：${missing.join('、')}。先到排单后台上传，再回排歌页换掉`, ...go('mass.html', '去排歌') });
    if (!slot('psalm')?.songs.length) out.push({ level: 'red', text: '答唱咏还没选', ...go('mass.html', '去选') });
    const empty = MUST_SONG.concat(MUST_ORD).filter(k => slot(k) && !slot(k).songs.length).map(k => LABEL[k]);
    if (empty.length) out.push({ level: 'wait', text: `还没选：${empty.join('、')}`, ...go('mass.html', '去选') });
    if (!m.setlistName) out.push({ level: 'wait', text: '歌排好了，但还没按「保存并更新乐谱」，团员的乐谱还看不到', ...go('mass.html', '去保存') });
  }
  const noDuty = NEEDED.filter(k => !du[k]).map(k => ROLES.find(r => r[0] === k)[1]);
  if (noDuty.length) out.push({ level: noDuty.includes('指挥') || noDuty.includes('答唱咏') ? 'red' : 'wait', text: `还没排：${noDuty.join('、')}`, ...go('duties.html', '去排') });
  if (!se) out.push({ level: 'wait', text: '座位还没排（进去会照上一次自动排好，看一下动一下就保存）', ...go('seating.html', '去排') });
  else {
    const noCape = seatedNames(d).concat(stageNames(d)).filter(n => members[n.toLowerCase()] && !capeOn(d, n));
    if (noCape.length) out.push({ level: 'info', text: `${noCape.length} 位还没有披肩号码：${noCape.join('、')}`, href: 'members.html', label: '去填' });
  }
  return out;
}
const statusOf = d => { const l = issues(d).map(i => i.level); return l.includes('red') ? 'red' : l.includes('wait') ? 'wait' : 'ok'; };

const seatedNames = d => Object.values(seatings[d]?.seats || {}).filter(Boolean);
const stageNames = d => STAGE.flatMap(k => splitNames(duties[d]?.[k]));

// ───────── 画面 ─────────
function render() {
  const isStaff = staff();
  renderNudge();
  renderBday();
  renderDates(isStaff);
  renderHead();
  renderRsvp();
  renderSpecials(isStaff);
  renderPrayer();
  const only = onlySpecial(date);
  ['todo', 'songs', 'people', 'seats', 'photos'].forEach(id => $(id).classList.toggle('hidden', only));
  if (only) { renderNotices(isStaff); return; }
  renderTodo(isStaff);
  renderSongs(isStaff);
  renderPeople(isStaff);
  renderSeats(isStaff);
  renderPhotos();
  renderNotices(isStaff);
}

// 登录了但还没填中文名／生日：提醒去补（按「等下再说」7 天内不再提）
const NUDGE_KEY = 'sicNudgeAt';
function renderNudge() {
  let info = null, snooze = 0;
  try { info = JSON.parse(localStorage.getItem('sicMyInfo') || 'null'); snooze = Number(localStorage.getItem(NUDGE_KEY) || 0); } catch { /* 没关系 */ }
  const miss = window.sicStaff?.me() && info ? [!info.cname && !info.noCname && '中文全名', !info.birthday && '生日'].filter(Boolean) : [];
  const show = miss.length && Date.now() - snooze > 7 * 864e5;
  $('nudge').classList.toggle('hidden', !show);
  if (!show) return;
  $('nudge').innerHTML = `<div>👋 你的资料还差：<b>${miss.join('、')}</b>。</div>
    <div class="mt-1.5 flex items-center gap-4"><a href="me.html#edit" class="font-semibold text-indigo-700 hover:underline">现在去补 ›</a><button id="nudge-later" class="text-xs text-amber-700 hover:underline">等下再说</button></div>`;
  $('nudge-later').addEventListener('click', () => { try { localStorage.setItem(NUDGE_KEY, String(Date.now())); } catch { /* 没关系 */ } renderNudge(); });
}
document.addEventListener('sic-info', () => { if (date) renderNudge(); });

// 寿星：今天到下一个主日（今天就是主日的话，到下个星期的主日）
function renderBday() {
  const dow = new Date(TODAY + 'T12:00').getDay(), last = dow === 0 ? 7 : 7 - dow;
  const days = Array.from({ length: last + 1 }, (_, i) => addDays(TODAY, i));
  const list = days.flatMap(d => memberList.filter(m => m.birthday === d.slice(5)).map(m => ({ n: m.cname || m.name, d })));
  $('bday').classList.toggle('hidden', !list.length);
  $('bday').innerHTML = list.length ? `<div class="font-semibold">🎂 寿星（今天到 ${md(days.at(-1))} 主日）</div>
    <div class="mt-1 space-y-0.5">${list.map(x => `<div>${esc(x.n)}　<span class="text-xs text-pink-700">${x.d === TODAY ? '今天生日 🎉' : `${md(x.d)} 星期${week(x.d)}`}</span></div>`).join('')}</div>` : '';
}

function renderDates(isStaff) {
  const dot = { red: '🔴', wait: '⏳', ok: '✅' };
  $('dates').innerHTML = dates().map(d => {
    const on = d === date;
    return `<button data-date="${d}" class="shrink-0 text-left rounded-xl border px-3 py-2 ${on ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-200 hover:border-indigo-300'} ${d < TODAY && !on ? 'opacity-60' : ''}">
      <div class="text-sm font-semibold whitespace-nowrap">${md(d)} <span class="font-normal text-xs ${on ? 'text-indigo-100' : 'text-slate-400'}">星期${week(d)}</span>${specials[d] && !onlySpecial(d) ? ' 💒' : ''}${isStaff && d >= TODAY && !onlySpecial(d) ? ` <span class="text-xs">${dot[statusOf(d)]}</span>` : ''}</div>
      <div class="text-[11px] max-w-[9rem] truncate ${on ? 'text-indigo-100' : 'text-slate-500'}">${esc(titleOf(d))}</div>
    </button>`;
  }).join('');
  $('dates').querySelector(`[data-date="${date}"]`)?.scrollIntoView({ inline: 'center', block: 'nearest' });
}
$('dates').addEventListener('click', e => {
  const b = e.target.closest('[data-date]'); if (!b) return;
  date = b.dataset.date;
  history.replaceState(null, '', `?d=${date}`);
  render();
});

function renderHead() {
  const lit = litDay(date);
  const [y, mo, dd] = date.split('-').map(Number);
  const notes = [masses[date]?.note, duties[date]?.note].filter(Boolean);
  const noteBtn = canNote() ? `<button id="btn-note" class="${EDIT_BTN} mt-2">✏️ ${notes.length ? '改备注' : '加备注'}</button>` : '';
  $('head').innerHTML = `
    <div class="text-sm text-slate-500">${y} 年 ${mo} 月 ${dd} 日　星期${week(date)}${date === TODAY ? '　<span class="text-indigo-600 font-semibold">今天</span>' : ''}</div>
    <div class="text-lg font-semibold mt-0.5">${onlySpecial(date) ? `💒 婚礼弥撒${specials[date].length > 1 ? ` × ${specials[date].length} 台` : ''}` : esc(titleOf(date))}</div>
    ${onlySpecial(date) ? '' : `<a href="calendar.html" class="inline-block mt-1 text-[11px] px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 font-semibold">${lit.cycle}年 · 礼仪日历 ›</a>`}
    ${notes.length ? `<div class="mt-2 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">📌 ${notes.map(esc).join('<br>📌 ')}</div>` : ''}
    ${noteBtn}`;
  $('btn-note')?.addEventListener('click', editNote);
}

// 首页直接改这一台的备注（跟排歌页的「备注」同一格），不用进排歌页
// 已经排了歌 → 存在那一台（masses）；还没排 → 先存在职务表那天（排歌页打开时会自动搬过去）
const canNote = () => !onlySpecial(date) && (can('mass') || can('duties'));
async function editNote() {
  const m = masses[date], du = duties[date];
  const toMass = !!m && can('mass');   // 只有职务表权限的：改职务表那一份（排歌那份他改不到）
  const cur = toMass ? [m.note, du?.note].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join('；') : du?.note || '';
  const v = prompt('这一台的备注（例如：不唱光荣颂；复制歌单文字时会带上）\n空白 = 拿掉备注', cur);
  if (v === null) return;
  const note = v.trim(), at = new Date().toISOString();
  try {
    if (toMass) {
      await setDoc(doc(db, 'masses', date), { note, updatedAt: at }, { merge: true });
      m.note = note;
      if (du?.note) { await updateDoc(doc(db, 'duties', date), { note: deleteField() }); delete du.note; }
    } else {
      await setDoc(doc(db, 'duties', date), { note, updatedAt: at }, { merge: true });
      (duties[date] ||= {}).note = note;
    }
    renderHead();
  } catch (err) { console.error(err); alert('没存到：' + (err.code || err.message)); }
}

function renderTodo(isStaff) {
  const box = $('todo');
  box.classList.toggle('hidden', !isStaff);
  if (!isStaff) return;
  const list = issues(date);
  const real = list.filter(i => i.level !== 'info');
  const icon = { red: '🔴', wait: '⏳', info: 'ℹ️' };
  box.className = `rounded-2xl border p-4 text-sm ${real.length ? 'bg-amber-50 border-amber-200' : 'bg-emerald-50 border-emerald-200'}`;
  box.innerHTML = `
    <div class="font-semibold ${real.length ? 'text-amber-900' : 'text-emerald-800'}">${real.length ? `还有 ${real.length} 件事要处理` : '✅ 这一台都准备好了'}</div>
    ${list.length ? `<div class="mt-2 space-y-1.5">${list.map(i => `
      <div class="flex items-start gap-2">
        <span class="shrink-0">${icon[i.level]}</span>
        <span class="flex-1 min-w-0 text-slate-700">${esc(i.text)}</span>
        <a href="${i.href}" class="shrink-0 text-indigo-600 hover:underline whitespace-nowrap">${i.label} →</a>
      </div>`).join('')}</div>` : ''}
    ${quickBar(date)}`;
}

// 后台：有那一页权限的人才看到「✏️ 改」，按了直接到那一页、同一天
const can = area => !!window.sicStaff?.can(area);
const EDIT_BTN = 'shrink-0 inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100';
const AREA_OF = { 'mass.html': 'mass', 'duties.html': 'duties', 'seating.html': 'seating' };
const editLink = (isStaff, page) => isStaff && can(AREA_OF[page]) ? `<a href="${page}?d=${date}" class="${EDIT_BTN}">✏️ 改</a>` : '';
// 这一台要改什么：排歌、职务、座位、点名、祈祷文、公告，一排按钮
function quickBar(d) {
  const sun = new Date(d + 'T00:00').getDay() === 0;
  const items = [
    ['mass', `mass.html?d=${d}`, '⛪ 排歌'],
    ['duties', `duties.html?d=${d}`, '🗓️ 职务'],
    ['seating', `seating.html?d=${d}`, '🪑 座位'],
    ['attendance', `attendance.html?d=${d}&k=${sun ? 'mass' : 'practice'}`, '📋 点名'],
    [null, `prayer.html?d=${d}`, '🙏 祈祷文'],
    ['notice', 'notices.html', '📢 公告'],
  ].filter(([a]) => !a || can(a));
  return `<div class="mt-3 pt-3 border-t border-black/5">
    <div class="text-xs text-slate-500 mb-1.5">🛠️ 这一台要改什么，直接按：</div>
    <div class="flex flex-wrap gap-1.5">${items.map(([, href, label]) => `<a href="${href}" class="px-3 py-1.5 rounded-lg bg-white border border-slate-200 hover:border-indigo-400 hover:text-indigo-700 text-sm font-medium text-slate-700">${label}</a>`).join('')}</div>
  </div>`;
}
const card = (title, right) => `<div class="flex items-center justify-between mb-2"><h2 class="font-semibold">${title}</h2>${right || ''}</div>`;

function renderSongs(isStaff) {
  const m = masses[date];
  if (!m) {
    $('songs').innerHTML = card('🎵 唱的歌', editLink(isStaff, 'mass.html')) + '<div class="text-sm text-slate-400">还没排</div>';
    return;
  }
  const slots = m.slots || [];
  const sets = [...new Set(slots.filter(s => ORDINARY.includes(s.key)).flatMap(s => s.songs.map(x => massSetOf(x.title))).filter(Boolean))];
  const odd = s => ORDINARY.includes(s.key) && s.songs.some(x => !massSetOf(x.title));
  const show = slots.filter(s => (PROPER_KEYS.includes(s.key) || !LABEL[s.key] && !ORDINARY.includes(s.key) && !['pre', 'post', 'pater', 'doxology', 'welcome'].includes(s.key) || odd(s)) && s.songs.length);
  const ids = show.flatMap(s => s.songs).filter(x => x.id && !x.missing).map(x => x.id);
  const song = x => x.missing
    ? `<span class="text-amber-600">⚠ ${esc(waTitle(x.title))}<span class="text-xs">（还没有谱）</span></span>`
    : `<a href="${scoreLink(x, ids)}" class="text-slate-800 hover:text-indigo-600 underline decoration-slate-200 underline-offset-4" title="${esc(x.title)}">${esc(waTitle(x.title))}</a>`;
  $('songs').innerHTML = card('🎵 唱的歌', editLink(isStaff, 'mass.html')) + `
    ${m.setlistName ? '' : '<div class="text-xs text-amber-700 mb-2">还在排，可能会改</div>'}
    ${sets.length ? `<div class="text-sm mb-2"><span class="text-slate-500">弥撒曲：</span>${esc(sets.join('、'))}</div>` : ''}
    <div id="alle-verse">${verseHtml(date)}</div>
    <div class="divide-y divide-slate-100">
      ${show.map(s => `
        <div class="flex gap-3 py-2 text-sm">
          <div class="w-20 shrink-0 text-slate-500">${esc(s.label)}${s.note ? `<div class="text-[11px] leading-snug text-slate-400">${esc(s.note)}</div>` : ''}</div>
          <div class="flex-1 min-w-0 space-y-0.5">${s.songs.map(x => `<div class="truncate">${song(x)}</div>${x.note ? `<div class="text-xs text-indigo-600">✎ ${esc(x.note)}</div>` : ''}${x.by ? `<div class="text-xs text-emerald-700">🎼 ${esc(x.by)} 指挥</div>` : ''}`).join('')}</div>
        </div>`).join('')}
    </div>
    ${m.setlistName ? `<a href="/?setlist=${encodeURIComponent(m.setlistName)}" class="mt-3 block text-center rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold py-2.5 text-sm">🎼 打开乐谱（翻页看）</a>` : ''}`;
}

function renderPeople(isStaff) {
  const du = duties[date] || {};
  $('people').innerHTML = card('👥 谁做什么', editLink(isStaff, 'duties.html')) + `
    <div class="grid grid-cols-3 gap-2">
      ${ROLES.filter(([k]) => du[k] || NEEDED.includes(k)).map(([k, l]) => `
        <div class="rounded-lg px-2.5 py-2 ${du[k] ? 'bg-slate-50' : 'border border-dashed border-slate-200'}">
          <div class="text-[11px] text-slate-400">${l}</div>
          <div class="text-sm truncate ${du[k] ? '' : 'text-slate-300'}">${esc(du[k] || '还没排')}</div>
        </div>`).join('')}
    </div>
    ${byHtml(masses[date])}`;
}
// 练指挥：这一台另外有人指挥某几首（弥撒排歌每首歌的 🎼）
function byHtml(m) {
  const map = new Map();
  (m?.slots || []).forEach(s => (s.songs || []).forEach(x => { if (x.by) map.set(x.by, [...(map.get(x.by) || []), s.label]); }));
  return map.size ? `<div class="mt-2 text-sm rounded-lg bg-emerald-50 px-3 py-2"><span class="text-emerald-700 font-semibold">🎼 另外指挥：</span>${[...map].map(([n, l]) => `${esc(n)}（${esc([...new Set(l)].join('、'))}）`).join('、')}</div>` : '';
}

// 披肩号码：座位表这一天改过的先算，不然照团员名单
// capes[名字] = 0 表示这场不穿
const memberCape = n => members[String(n).toLowerCase()]?.cape || null;
const capeOn = (d, n) => { const c = seatings[d]?.capes; return c && n in c ? (c[n] || null) : memberCape(n); };
const capeOf = n => capeOn(date, n);
function renderSeats(isStaff) {
  const s = seatings[date];
  if (!s) {
    $('seats').innerHTML = card('🪑 座位', editLink(isStaff, 'seating.html')) + '<div class="text-sm text-slate-400">还没排</div>';
    return;
  }
  const rows = Array.from({ length: s.nRows || 0 }, (_, r) => Array.from({ length: s.cols || 5 }, (_, c) => s.seats?.[`${r}-${c}`] || ''));
  const front = s.front || [];   // 台前那一排（指挥、乐手、领唱…）
  const seated = rows.flat().concat(front).filter(Boolean);
  const stage = STAGE.flatMap(k => splitNames(duties[date]?.[k]).map(n => ({ n, role: ROLES.find(r => r[0] === k)[1] })));
  const all = [...new Set(seated.concat(stage.map(p => p.n)))].sort((a, b) => a.localeCompare(b, 'zh'));
  const meKey = me.toLowerCase();
  let where = '';
  if (me) {
    const st = stage.find(p => p.n.toLowerCase() === meKey);
    const r = rows.findIndex(row => row.some(n => n.toLowerCase() === meKey));
    const f = front.findIndex(n => n.toLowerCase() === meKey);
    if (f >= 0) where = `你坐<b>台前</b>，从左边数第 <b>${f + 1}</b> 个${st ? `（${st.role}）` : ''}`;
    else if (st && r < 0) where = `你今天是<b>${st.role}</b>，不用坐歌咏团的位子`;
    else if (r >= 0) where = `你坐<b>第 ${r + 1} 排</b>，从左边数第 <b>${rows[r].findIndex(n => n.toLowerCase() === meKey) + 1}</b> 个`;
    else if ((s.absent || []).some(n => n.toLowerCase() === meKey)) where = '这天写你没来';
    else where = '这天还没有你的位子';
    if (capeOf(me)) where += `　·　披肩 <b>#${capeOf(me)}</b>`;
  }
  const withCape = seated.concat(stage.map(p => p.n)).filter(capeOf);
  // 这一场来一起唱的 guest（慕道班、主日学…）：座位下面写他是哪里来的
  const guestGroup = n => (s.guests || []).find(g => g.name === n)?.group || '';
  const guests = seated.filter(guestGroup);
  $('seats').innerHTML = card('🪑 座位', editLink(isStaff, 'seating.html')) + `
    <div class="flex flex-wrap items-center gap-2 mb-3 text-sm">
      <select id="me" class="border border-slate-300 rounded-lg px-2 py-1.5 bg-white text-sm">
        <option value="">找我的位子…</option>
        ${all.map(n => `<option ${n.toLowerCase() === meKey ? 'selected' : ''}>${esc(n)}</option>`).join('')}
      </select>
      ${where ? `<span class="text-slate-700">${where}</span>` : ''}
      ${!window.sicStaff?.me() ? '<button id="btn-login" class="text-xs text-indigo-600 hover:underline">📱 用电话登录，自动找到我</button>' : ''}
    </div>
    ${seatGrid({
      rows, front,
      isMe: n => !!meKey && n.toLowerCase() === meKey,
      frontSub: n => stage.filter(p => p.n.toLowerCase() === n.toLowerCase()).map(p => p.role).join('·') || (capeOf(n) ? `#${capeOf(n)}` : ''),
      sub: n => capeOf(n) ? `#${capeOf(n)}` : guestGroup(n),
    })}
    ${guests.length ? `<div class="text-xs text-violet-700 mt-2">🙋 Guest：${guests.map(n => `${esc(n)}（${esc(guestGroup(n))}）`).join('、')}</div>` : ''}
    ${stage.length && !front.length ? `<div class="text-xs text-slate-500 mt-2">台前：${stage.map(p => `${p.role} ${esc(p.n)}`).join('　')}</div>` : ''}
    ${isStaff ? `<div class="text-xs text-slate-500 mt-1">要带 <b>${withCape.length}</b> 件披肩${(s.absent || []).length ? `　·　没来：${(s.absent || []).map(esc).join('、')}` : ''}</div>` : ''}`;
  $('btn-login')?.addEventListener('click', () => window.sicLogin?.open());
  $('me').addEventListener('change', e => {
    me = e.target.value;
    try { me ? localStorage.setItem('sicMyName', me) : localStorage.removeItem('sicMyName'); } catch { /* 没关系 */ }
    renderSeats(staff());
  });
}

// 💒 婚礼弥撒：唱什么、谁做什么、谁来唱；登录了的人有份就标出来
function renderSpecials(isStaff) {
  const list = specials[date] || [];
  const box = $('specials');
  box.classList.toggle('hidden', !list.length);
  const meM = me ? findMember(me, memberList) || { name: me } : null;
  const isMe0 = n => meM && findMember(n, [meM]) === meM;
  const sameName = n => meM && findMember(n, [meM], true) === meM;
  const ids = list.flatMap(w => (w.slots || []).flatMap(s => s.songs || [])).filter(x => x.id && !x.missing).map(x => x.id);
  const song = x => `<a href="${scoreLink(x, ids)}" class="text-slate-800 hover:text-indigo-600 underline decoration-slate-200 underline-offset-4" title="${esc(x.title)}">${esc(waTitle(x.title))}</a>`;
  box.innerHTML = list.map(w => {
    // 座位表加的 guest（Theresa Ng）不要因为第一个字一样就当成团员 Theresa 玉娥
    const guests = new Set((wseats[w.id]?.guests || []).map(g => String(g.name).toLowerCase()));
    const isMe = n => !guests.has(String(n).toLowerCase()) && isMe0(n);
    const roles = (w.roles || []).filter(r => r.name);
    const mine = roles.filter(r => isMe(r.name)).map(r => roleZh(r.role)).concat((w.singers || []).some(isMe) ? ['唱'] : []);
    return `<section class="bg-white rounded-2xl border border-rose-200 p-4">
      ${card(`💒 ${esc(timeText(w.time))}　${esc(w.title)}`, isStaff && (can('mass') || can('seating')) ? `<span class="shrink-0 flex gap-1.5">${can('mass') ? `<a href="mass.html?id=${encodeURIComponent(w.id)}" class="${EDIT_BTN}">✏️ 改歌</a>` : ''}${can('seating') ? `<a href="seating.html?e=${encodeURIComponent(w.id)}" class="${EDIT_BTN}">🪑 座位</a>` : ''}</span>` : '')}
      ${mine.length ? `<div class="mb-2 text-sm rounded-lg bg-rose-50 text-rose-800 px-3 py-2">🙋 你这台有份：<b>${esc(mine.join('、'))}</b></div>` : ''}
      ${w.note ? `<div class="mb-2 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">📌 ${esc(w.note)}</div>` : ''}
      <div class="divide-y divide-slate-100">
        ${(w.slots || []).filter(s => s.songs?.length).map(s => `
          <div class="flex gap-3 py-2 text-sm">
            <div class="w-20 shrink-0 text-slate-500">${esc(s.label)}</div>
            <div class="flex-1 min-w-0 space-y-0.5">${s.songs.map(x => `<div class="truncate">${song(x)}</div>`).join('')}</div>
          </div>`).join('')}
      </div>
      ${w.setlistName ? `<a href="/?setlist=${encodeURIComponent(w.setlistName)}" class="mt-2 mb-3 block text-center rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold py-2.5 text-sm">🎼 打开乐谱（翻页看）</a>` : ''}
      ${roles.length ? `<div class="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-2">${roles.map(r => `
        <div class="rounded-lg px-2.5 py-2 ${isMe(r.name) ? 'bg-rose-100' : 'bg-slate-50'}">
          <div class="text-[11px] text-slate-400">${esc(roleZh(r.role))}</div>
          <div class="text-sm truncate">${esc(r.name)}</div>
        </div>`).join('')}</div>` : ''}
      ${(w.singers || []).length ? `<div class="mt-3 text-sm"><span class="text-slate-500">🎤 来唱（${w.singers.length}）：</span>${w.singers.map(n => isMe(n) ? `<b class="text-rose-700">${esc(n)}</b>` : esc(n)).join('、')}</div>` : ''}
      ${wedSeats(w, sameName)}
      ${photoBlock(w.id)}
    </section>`;
  }).join('');
}

// 座位格子（主日、婚礼共用）：▲ 前面 → 台前一排 → 第 1、2、3 排；自己的位子变紫色
function seatGrid({ rows, front = [], isMe, sub, frontSub }) {
  const box = (n, base, extra = '') => `<div class="flex-1 min-w-0 ${extra} h-11 rounded-lg border text-center px-0.5 flex flex-col justify-center ${!n ? 'border-dashed border-slate-100' : isMe(n) ? 'bg-indigo-600 border-indigo-600 text-white' : base}">
    ${n ? `<span class="block truncate text-[12px] tracking-tight leading-tight">${esc(n)}</span><span class="block truncate text-[10px] leading-tight ${isMe(n) ? 'text-indigo-100' : 'text-slate-400'}">${esc((n && (frontSub && extra ? frontSub(n) : sub(n))) || '')}</span>` : ''}
  </div>`;
  return `<div class="text-center text-xs text-slate-400 mb-1.5">▲ 前面（祭台／指挥）</div>
    <div class="space-y-1">
      ${front.some(Boolean) ? `
        <div class="flex justify-center gap-1 pb-1.5 mb-0.5 border-b border-dashed border-slate-200">
          <div class="w-6 shrink-0 text-[10px] text-slate-400 flex items-center justify-center">台前</div>
          ${front.map(n => box(n, 'bg-emerald-50 border-emerald-200', 'max-w-[5.5rem]')).join('')}
        </div>` : ''}
      ${rows.map((row, r) => `
        <div class="flex gap-1">
          <div class="w-6 shrink-0 text-[11px] text-slate-400 flex items-center justify-center">${r + 1}</div>
          ${row.map(n => box(n, 'bg-slate-50 border-slate-200')).join('')}
        </div>`).join('')}
    </div>`;
}

// 婚礼排了座位：跟主日一样的格子，自己的位子标出来；要穿披肩的话说一声
function wedSeats(w, isMe) {
  const s = wseats[w.id];
  if (!s?.seats) return '';
  const rows = Array.from({ length: s.nRows || 0 }, (_, r) => Array.from({ length: s.cols || 5 }, (_, c) => s.seats[`${r}-${c}`] || ''));
  const front = s.front || [];
  const r = rows.findIndex(row => row.some(n => n && isMe(n)));
  const f = front.findIndex(n => n && isMe(n));
  const roleOf = n => (w.roles || []).filter(x => x.name && x.name.toLowerCase() === n.toLowerCase()).map(x => roleZh(x.role)).join('·');
  const cape = n => {
    if (s.noCapes) return '';
    const o = s.capes?.[n];
    if (o === 0) return '';
    return o ? `#${o}` : memberCape(n) ? `#${memberCape(n)}` : '';
  };
  const where = f >= 0 ? `你坐<b>台前</b>，从左边数第 <b>${f + 1}</b> 个`
    : r >= 0 ? `你坐<b>第 ${r + 1} 排</b>，从左边数第 <b>${rows[r].findIndex(n => n && isMe(n)) + 1}</b> 个` : '';
  return `<div class="mt-3 rounded-xl border border-slate-200 p-3">
    <div class="text-sm text-slate-500 mb-2">🪑 座位${s.noCapes ? '（这台不穿披肩）' : '（👘 这台要穿披肩）'}${where ? `　<span class="text-slate-700">${where}</span>` : ''}</div>
    ${seatGrid({ rows, front, isMe: n => !!isMe(n), sub: n => cape(n) || roleOf(n), frontSub: n => roleOf(n) || cape(n) })}
  </div>`;
}

// 阿肋路亚经文（福音前欢呼中间唱的那一句）：存在 prayers/{礼仪key}.verse.{甲|乙|丙}，祈祷文页输入
function verseHtml(d) {
  const lit = litDay(d), v = prayers[lit.key]?.verse?.[lit.cycle];
  return v ? `<div class="text-sm mb-2 rounded-lg bg-indigo-50 px-3 py-2"><span class="text-indigo-700 font-semibold">阿肋路亚经文：</span>${esc(v)}</div>` : '';
}

// 公告 + 要练的歌（还在显示的公告都放这里，不管选哪一天）
// 练习前祈祷文（主日才有）：星期四、星期六练习那天自动打开，其他时候按一下展开
const prayers = {};
async function renderPrayer() {
  const box = $('prayer'), d = date;
  const sun = new Date(d + 'T12:00').getDay() === 0;
  box.classList.toggle('hidden', !sun);
  if (!sun) return;
  const lit = litDay(d);
  prayers[lit.key] ??= await loadPrayer(lit.key);
  if (d !== date) return;   // 读的时候已经换了别天
  const p = prayers[lit.key];
  if ($('alle-verse')) $('alle-verse').innerHTML = verseHtml(d);
  const ahead = Math.round((new Date(d + 'T12:00') - new Date(TODAY + 'T12:00')) / 864e5);
  const wasOpen = box.dataset.date === d ? box.open : [4, 6].includes(new Date().getDay()) && ahead >= 0 && ahead < 7;
  box.dataset.date = d;
  const para = (h, t, ref = '') => `<div><div class="text-sm font-semibold text-indigo-700 mb-1">${h}${ref ? `<span class="font-normal text-slate-400">（${esc(ref)}）</span>` : ''}</div><p class="leading-loose text-[15px]">${esc(t)}</p></div>`;
  box.innerHTML = `
    <summary class="flex items-center gap-2 cursor-pointer list-none">
      <span class="font-semibold">🙏 练习前祈祷文</span>
      <span class="flex-1 min-w-0 truncate text-xs text-slate-400">${esc(bookName(lit.key, lit.name))}</span>
      <span class="text-slate-400 text-sm group-open:rotate-90 transition-transform">›</span>
    </summary>
    <div class="mt-3 space-y-4">
      ${p?.entrance ? para('进堂咏', p.entrance, p.ref) : ''}
      ${p?.collect ? para('集祷经', '请大家祈祷：' + p.collect) : ''}
      ${p?.verse?.[lit.cycle] ? para(`阿肋路亚经文（${lit.cycle}年）`, p.verse[lit.cycle]) : ''}
      ${p?.imageUrl ? `<img src="${esc(p.imageUrl)}" alt="经书这一页" class="w-full rounded-xl border border-slate-200">` : ''}
      ${p ? '' : '<div class="text-sm text-amber-700 bg-amber-50 rounded-xl px-3 py-2">这个主日的进堂咏、集祷经还没有人输入。<a href="prayer.html?d=' + d + '" class="underline font-semibold">去输入（一次就好）</a></div>'}
      ${para('圣女则济利亚祷文', CECILIA)}
      <a href="prayer.html?d=${d}" class="block text-center text-xs text-indigo-600 hover:underline">打开祈祷文页（可以复制给 WhatsApp）→</a>
    </div>`;
  box.open = wasOpen;
}

function renderNotices(isStaff) {
  const box = $('notices');
  box.classList.toggle('hidden', !notices.length && !isStaff);
  box.innerHTML = card('📢 公告 · 要练的歌', `<a href="notices.html" class="text-xs text-indigo-600 hover:underline">${isStaff ? '发 / 改 →' : '全部 →'}</a>`) + (notices.length
    ? `<div class="divide-y divide-slate-100">${notices.map(n => `<div class="py-3 first:pt-0 last:pb-0">${noticeHtml(n, { titles: songTitles, compact: true })}</div>`).join('')}</div>
       ${notices.some(n => (n.songs || []).length) ? '<a href="songs.html?f=practice" class="mt-3 block text-center rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold py-2.5 text-sm">📚 在歌单目录看全部要练的歌</a>' : ''}`
    : '<div class="text-sm text-slate-400">现在没有公告</div>');
}

// ───────── 会不会来：团员在这里按（代替 WA 投票）─────────
// 规矩：这个礼拜或上个礼拜的星期四／六至少来一次练习，主日才排位子、拿披肩
const addDays = (d, n) => { const x = new Date(d + 'T12:00'); x.setDate(x.getDate() + n); return iso(x); };
// 特别练习（例如周六下午加练）：点名后台的人在这里加 → rsvp/{日期}_other = { extra: true, label, start, end }
//   一天最多一个；点名页的「其他活动」就是它，按「不来」一样自动算请假
const WD = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const wd = dt => WD[new Date(dt + 'T12:00').getDay()];
const canSlot = () => can('attendance') || can('admin');
let slotForm = false;
let adjId = null;   // 正在调整哪一场星期四／六练歌
// 平时的时间（只是显示；迟到／早退怎么算看 checkin-common.js 的 DEFAULT_TIME）
// 某一场调整过：rsvp/{日期}_practice 多了 off（这次没有练习）或 start／end（改时间）、reason（原因）；投票留着，恢复原样就回来
const SLOT_TIME = { practice: { start: '20:00', end: '22:30' }, mass: { start: '11:00', end: '12:30' } };
const h12 = t => { const [h, m] = t.split(':').map(Number); return `${h > 12 ? h - 12 : h || 12}:${String(m).padStart(2, '0')}`; };
const ampm = t => { const h = Number(t.split(':')[0]); return h < 12 ? '早上' : h < 13 ? '中午' : h < 18 ? '下午' : '晚上'; };
const timeRange = (a, b) => a ? `${ampm(a)} ${h12(a)}${b ? `–${h12(b)}` : ''}` : '';
const rsvpSlots = d => {
  const base = [[addDays(d, -3), 'practice', '星期四练歌'], [addDays(d, -1), 'practice', '星期六练歌'], [d, 'mass', '主日弥撒']]
    .map(([dt, kind, label]) => {
      const id = `${dt}_${kind}`, o = kind === 'practice' ? rsvps[id] || {} : {};
      return { id, date: dt, kind, label, ...SLOT_TIME[kind], ...(o.start ? { start: o.start, end: o.end, moved: true } : {}), off: !!o.off, reason: o.reason || '' };
    });
  const lo = addDays(d, -6);
  const extra = Object.entries(rsvps).filter(([, v]) => v.extra && v.date >= lo && v.date <= d)
    .map(([id, v]) => ({ id, date: v.date, kind: 'other', label: v.label || '特别练习', start: v.start, end: v.end, extra: true }));
  const order = { practice: 0, other: 1, mass: 2 };
  return [...base, ...extra].sort((a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind]);
};
async function saveAdj(btn) {
  const x = rsvpSlots(date).find(s => s.id === adjId);
  if (!x) return;
  const start = $('adj-start').value, end = $('adj-end').value, reason = $('adj-reason').value.trim();
  const usual = start === SLOT_TIME.practice.start && end === SLOT_TIME.practice.end;
  const act = btn === 'adj-time' && usual ? 'adj-reset' : btn;
  if (act === 'adj-time' && (!start || !end || start >= end)) return alert('开始时间要比结束时间早。');
  if (act === 'adj-off' && !confirm(`${x.label} ${md(x.date)} 这次没有练习？\n团员会看到，也不能按会来／请假。`)) return;
  const by = window.sicStaff?.me()?.name || '', gone = deleteField();
  const patch = act === 'adj-reset' ? { off: gone, start: gone, end: gone, reason: gone, adjBy: gone }
    : act === 'adj-off' ? { off: true, start: gone, end: gone, reason, adjBy: by }
    : { off: gone, start, end, reason, adjBy: by };
  try {
    await window.sicStaff.withAuth(() => setDoc(doc(db, 'rsvp', x.id), { date: x.date, kind: 'practice', ...patch, updatedAt: new Date().toISOString() }, { merge: true }));
    const cur = rsvps[x.id] ||= { date: x.date, kind: 'practice' };
    Object.entries(patch).forEach(([k, v]) => { if (v === gone) delete cur[k]; else cur[k] = v; });
    adjId = null;
    renderRsvp();
  } catch (err) { console.error(err); alert('没存到，检查一下网络。'); }
}
function renderRsvp() {
  const box = $('rsvp');
  const show = new Date(date + 'T12:00').getDay() === 0 && date >= TODAY && !onlySpecial(date);
  box.classList.toggle('hidden', !show);
  if (!show) return;
  const meM = window.sicStaff?.me();
  const isStaff = staff();
  const who = (v, want) => Object.entries(v.votes || {}).filter(([, x]) => x === want).map(([id]) => v.names?.[id] || memberList.find(m => m.id === id)?.name || '?');
  loadReasons(meM);
  box.innerHTML = card('🗳️ 这个礼拜会来吗？', '') + `
    ${meM ? '' : '<div class="mb-2 text-sm"><button id="btn-login-vote" class="text-indigo-600 hover:underline">📱 用电话登录就可以按</button></div>'}
    <div class="divide-y divide-slate-100">
      ${rsvpSlots(date).map(x => {
        const v = rsvps[x.id] || {};
        const mine = meM ? v.votes?.[meM.id] : null;
        const yes = who(v, 'Y'), no = who(v, 'N');
        const noTxt = Object.entries(v.votes || {}).filter(([, k]) => k === 'N').map(([id]) => { const r = reasons[`${x.id}_${id}`]?.reason; return esc(v.names?.[id] || memberList.find(m => m.id === id)?.name || '?') + (r ? `<span class="text-slate-500">（${esc(r)}）</span>` : ''); });
        const myWhy = meM ? reasons[`${x.id}_${meM.id}`]?.reason : '';
        const past = x.date < TODAY;
        const canAdj = x.kind === 'practice' && canSlot() && !past;
        const btn = (k, txt, on) => `<button data-vote="${x.id}" data-v="${k}" class="px-3 py-1.5 rounded-lg border text-sm ${mine === k ? on : 'border-slate-200 text-slate-600 hover:bg-slate-50'}">${txt}</button>`;
        return `<div class="py-2.5 flex flex-wrap items-center gap-2">
          <div class="flex-1 min-w-[8rem]">
            <div class="text-sm font-semibold">${x.extra ? '⭐ ' : ''}${esc(x.label)} <span class="font-normal text-slate-400">${x.extra ? `${wd(x.date)} ` : ''}${md(x.date)}${x.start && !x.off ? ` · ${timeRange(x.start, x.end)}` : ''}</span>${x.moved && !x.off ? ' <span class="text-xs font-normal text-amber-700">⏰ 时间改了</span>' : ''}${canAdj ? `<button data-adj="${x.id}" class="ml-1 text-xs font-normal text-indigo-600 hover:underline">✏️ 调整</button>` : ''}
              ${x.extra && canSlot() ? `<a href="attendance.html?d=${x.date}&k=other" class="ml-1 text-xs font-normal text-indigo-600 hover:underline">📋 点名</a><button data-slot-del="${x.id}" class="ml-1 text-xs font-normal text-slate-400 hover:text-red-500" title="拿掉这个特别练习">✕</button>` : ''}</div>
            ${x.off ? `<div class="text-sm text-amber-700">🚫 这次没有练习${x.reason ? `：${esc(x.reason)}` : ''}</div>` : `${x.moved && x.reason ? `<div class="text-xs text-amber-700">${esc(x.reason)}</div>` : ''}<div class="text-xs text-slate-500">🙋 ${yes.length} 会来　🙅 ${no.length} 不来</div>`}
            ${isStaff && !x.off && yes.length + no.length ? `<div class="text-[11px] text-slate-400 mt-0.5">${yes.length ? `会来：${yes.map(esc).join('、')}` : ''}${no.length ? `${yes.length ? '<br>' : ''}不来：${noTxt.join('、')}` : ''}</div>` : ''}
          </div>
          ${x.off ? '' : meM && !past ? `<div class="flex gap-1.5">${btn('Y', '🙋 会来', 'bg-emerald-600 border-emerald-600 text-white')}${btn('N', '📝 请假（不来）', 'bg-slate-600 border-slate-600 text-white')}</div>`
            : past ? '<span class="text-xs text-slate-400">已经过了</span>' : ''}
          ${!x.off && meM && !past && mine === 'N' && leaveFor !== x.id ? `<div class="basis-full text-xs text-slate-600">📝 请假原因：${myWhy ? esc(myWhy) : '<span class="text-amber-700">还没写</span>'} <button data-reason-edit="${x.id}" class="ml-1 text-indigo-600 hover:underline">✏️ ${myWhy ? '改' : '补写'}</button></div>` : ''}
          ${!x.off && meM && !past && leaveFor === x.id ? `<div class="basis-full rounded-xl border border-slate-300 bg-slate-50 p-3 space-y-2 text-sm">
            <div class="font-semibold">📝 请假原因（一定要写）</div>
            <input id="leave-reason" maxlength="200" value="${esc(myWhy || '')}" placeholder="例如：出差、家里有事、身体不舒服" class="w-full border border-slate-300 rounded-lg px-2 py-1.5">
            <div class="flex gap-2"><button id="leave-send" data-slot="${x.id}" class="px-3 py-1.5 rounded-lg bg-slate-700 text-white font-semibold">送出请假</button><button id="leave-cancel" class="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-600">取消</button></div>
          </div>` : ''}
          ${adjId === x.id && canAdj ? `<div class="basis-full rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2 text-sm">
            <div class="font-semibold text-indigo-800">✏️ 调整 ${esc(x.label)} ${md(x.date)}</div>
            <div class="flex flex-wrap gap-2 items-center"><input id="adj-start" type="time" value="${x.start}" class="border border-slate-300 rounded-lg px-2 py-1.5"> 到 <input id="adj-end" type="time" value="${x.end}" class="border border-slate-300 rounded-lg px-2 py-1.5"></div>
            <input id="adj-reason" value="${esc(x.reason)}" placeholder="原因（可以不写），例如：朝拜圣体之后才开始" class="w-full border border-slate-300 rounded-lg px-2 py-1.5">
            <div class="flex flex-wrap gap-2">
              <button id="adj-time" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-semibold">存新时间</button>
              <button id="adj-off" class="px-3 py-1.5 rounded-lg border border-amber-400 text-amber-700 font-semibold">这次没有练习</button>
              ${x.off || x.moved ? '<button id="adj-reset" class="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-600">恢复原样</button>' : ''}
              <button id="adj-close" class="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-600">取消</button>
            </div>
            <div class="text-[11px] text-slate-500">已经按了会来／请假的不会不见，恢复原样就回来。改时间后，点名开 QR 会照新时间算迟到。</div>
          </div>` : ''}
        </div>`;
      }).join('')}
    </div>
    ${canSlot() && date >= TODAY ? (slotForm ? `
      <div class="mt-2 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2 text-sm">
        <div class="font-semibold text-indigo-800">➕ 加一个特别练习</div>
        <div class="flex flex-wrap gap-2 items-center">
          <input id="slot-date" type="date" min="${addDays(date, -6)}" max="${date}" value="${addDays(date, -1)}" class="border border-slate-300 rounded-lg px-2 py-1.5">
          <input id="slot-start" type="time" value="14:00" class="border border-slate-300 rounded-lg px-2 py-1.5"> 到
          <input id="slot-end" type="time" value="16:00" class="border border-slate-300 rounded-lg px-2 py-1.5">
        </div>
        <input id="slot-label" placeholder="叫什么？例如：周六下午加练" value="特别练习" class="w-full border border-slate-300 rounded-lg px-2 py-1.5">
        <div class="flex gap-2">
          <button id="slot-save" class="px-4 py-1.5 rounded-lg bg-indigo-600 text-white font-semibold">加上去</button>
          <button id="slot-cancel" class="px-4 py-1.5 rounded-lg border border-slate-300 text-slate-600">取消</button>
        </div>
        <div class="text-[11px] text-slate-500">加了之后团员就可以按会来／请假；当天在点名页选「其他活动」点名、开 QR。</div>
      </div>` : '<button id="slot-add" class="mt-2 text-sm font-semibold text-indigo-600 hover:underline">➕ 加特别练习（例如周六下午）</button>') : ''}
    <div class="text-[11px] text-slate-400 mt-2">这个礼拜或上个礼拜的星期四／六至少来一次练习，主日才排位子、拿披肩。按「会来」的可以先排位子。</div>`;
  $('btn-login-vote')?.addEventListener('click', () => window.sicLogin?.open());
  $('slot-add')?.addEventListener('click', () => { slotForm = true; renderRsvp(); });
  $('slot-cancel')?.addEventListener('click', () => { slotForm = false; renderRsvp(); });
  $('slot-save')?.addEventListener('click', async () => {
    const dt = $('slot-date').value, label = $('slot-label').value.trim() || '特别练习';
    const start = $('slot-start').value, end = $('slot-end').value;
    if (!dt || dt < addDays(date, -6) || dt > date) return alert('日期要在这个礼拜里（星期一到这个主日）');
    const id = `${dt}_other`;
    if (rsvps[id]?.extra) return alert(`${md(dt)} 已经有一个特别练习了（一天只能一个）。要改的话先按 ✕ 拿掉再加。`);
    const v = { date: dt, kind: 'other', extra: true, label, start, end, by: window.sicStaff?.me()?.name || '', updatedAt: new Date().toISOString() };
    try {
      await setDoc(doc(db, 'rsvp', id), v, { merge: true });
      rsvps[id] = { ...(rsvps[id] || {}), ...v };
      slotForm = false;
      renderRsvp();
    } catch (err) { console.error(err); alert('没存到，检查一下网络。'); }
  });
}
$('rsvp').addEventListener('click', async e => {
  const adj = e.target.closest('[data-adj]');
  if (adj) { adjId = adjId === adj.dataset.adj ? null : adj.dataset.adj; return renderRsvp(); }
  if (e.target.id === 'adj-close') { adjId = null; return renderRsvp(); }
  if (['adj-time', 'adj-off', 'adj-reset'].includes(e.target.id)) return saveAdj(e.target.id);
  const del = e.target.closest('[data-slot-del]');
  if (del) {
    const id = del.dataset.slotDel, v = rsvps[id] || {};
    const n = Object.keys(v.votes || {}).length;
    if (!confirm(`拿掉「${v.label || '特别练习'}」（${md(v.date)}）？${n ? `\n已经有 ${n} 个人按了会来／请假，这些也会一起没掉。` : ''}`)) return;
    try { await deleteDoc(doc(db, 'rsvp', id)); delete rsvps[id]; renderRsvp(); }
    catch (err) { console.error(err); alert('没拿掉，检查一下网络。'); }
    return;
  }
  const ed = e.target.closest('[data-reason-edit]');
  if (ed) { leaveFor = ed.dataset.reasonEdit; renderRsvp(); return $('leave-reason')?.focus(); }
  if (e.target.id === 'leave-cancel') { leaveFor = null; return renderRsvp(); }
  if (e.target.id === 'leave-send') return sendLeave(e.target);
  const b = e.target.closest('[data-vote]'); if (!b) return;
  const meM = window.sicStaff?.me(); if (!meM) return;
  const id = b.dataset.vote, v = b.dataset.v;
  const x = rsvpSlots(date).find(s => s.id === id);
  const cur = rsvps[id] ||= { date: x.date, kind: x.kind, votes: {}, names: {} };
  cur.votes ||= {}; cur.names ||= {};
  const undo = cur.votes[meM.id] === v;   // 再按一次同一个 = 取消
  // 请假一定要写原因：先开一格写原因，按「送出请假」才存
  if (v === 'N' && !undo) { leaveFor = id; renderRsvp(); return $('leave-reason')?.focus(); }
  const wasN = cur.votes[meM.id] === 'N';
  leaveFor = null;
  b.disabled = true;
  try {
    if (undo) {
      await window.sicStaff.withAuth(() => updateDoc(doc(db, 'rsvp', id), { [`votes.${meM.id}`]: deleteField(), updatedAt: new Date().toISOString() }));
      delete cur.votes[meM.id];
    } else {
      await window.sicStaff.withAuth(() => setDoc(doc(db, 'rsvp', id), { date: x.date, kind: x.kind, votes: { [meM.id]: v }, names: { [meM.id]: meM.name }, updatedAt: new Date().toISOString() }, { merge: true }));
      cur.votes[meM.id] = v; cur.names[meM.id] = meM.name;
    }
    if (wasN) dropReason(id, meM.id);   // 不请假了：原因一起拿掉
  } catch (err) { console.error(err); alert('没存到，检查一下网络。'); }
  renderRsvp();
});

// 请假原因：点名负责人读这几天全部；团员只读自己按了请假的那几格
async function loadReasons(meM) {
  const key = `${date}|${canSlot() ? '*' : meM?.id || ''}`;
  if (reasonsFor === key) return;
  reasonsFor = key;
  try {
    if (canSlot()) {
      const q = await getDocs(query(collection(db, 'leave_reasons'), where(documentId(), '>=', addDays(date, -7)), where(documentId(), '<=', date + '')));
      q.docs.forEach(d => { reasons[d.id] = d.data(); });
    } else if (meM) {
      const mine = rsvpSlots(date).filter(x => rsvps[x.id]?.votes?.[meM.id] === 'N');
      if (!mine.length) return;
      await Promise.all(mine.map(async x => { const s = await getDoc(doc(db, 'leave_reasons', `${x.id}_${meM.id}`)); if (s.exists()) reasons[s.id] = s.data(); }));
    } else return;
  } catch (err) { console.warn('请假原因读不到', err); return; }
  renderRsvp();
}
async function sendLeave(b) {
  const meM = window.sicStaff?.me(); if (!meM) return;
  const id = b.dataset.slot, x = rsvpSlots(date).find(s => s.id === id);
  const reason = $('leave-reason').value.trim();
  if (!reason) { alert('请先写请假原因，才能送出。'); return $('leave-reason').focus(); }
  if (!x) return;
  b.disabled = true;
  const k = `${id}_${meM.id}`, at = new Date().toISOString();
  try {
    await window.sicStaff.withAuth(() => setDoc(doc(db, 'leave_reasons', k), { slot: id, member: meM.id, name: meM.name, reason, updatedAt: at }));
    reasons[k] = { slot: id, member: meM.id, name: meM.name, reason };
    const cur = rsvps[id] ||= { date: x.date, kind: x.kind, votes: {}, names: {} };
    cur.votes ||= {}; cur.names ||= {};
    if (cur.votes[meM.id] !== 'N') {
      await window.sicStaff.withAuth(() => setDoc(doc(db, 'rsvp', id), { date: x.date, kind: x.kind, votes: { [meM.id]: 'N' }, names: { [meM.id]: meM.name }, updatedAt: at }, { merge: true }));
      cur.votes[meM.id] = 'N'; cur.names[meM.id] = meM.name;
    }
    leaveFor = null;
  } catch (err) { console.error(err); b.disabled = false; return alert('没存到，检查一下网络。'); }
  renderRsvp();
}
function dropReason(slot, mid) {
  const k = `${slot}_${mid}`;
  delete reasons[k];
  Promise.resolve().then(() => window.sicStaff.withAuth(() => deleteDoc(doc(db, 'leave_reasons', k)))).catch(() => {});
}

// ───────── 合照：每一台一个相册；相片放 Cloudinary（乐谱也放那里），资料库只记连结 ─────────
// 有「合照」权限的人（密码管理里开）才能加、拿掉；大家都看得到
const canPhoto = () => !!window.sicStaff?.can('photos');
const thumb = url => url.replace('/upload/', '/upload/c_fill,w_300,h_300,q_auto,f_auto/');
const full = url => url.replace('/upload/', '/upload/q_auto,f_auto/');
// main = 主日那一张卡片（标题大一点）；婚礼卡片里面的小一点
function photoBlock(key, main = false) {
  const items = photos[key]?.items || [];
  const can = canPhoto();
  if (!items.length && !can) return '';
  const add = can ? `<label class="shrink-0 text-xs px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer"><span>＋ 加照片</span><input type="file" accept="image/*" multiple data-photo-up="${esc(key)}" class="hidden"></label>` : '';
  const title = `📷 合照${items.length ? `（${items.length}）` : ''}`;
  return `<div class="${main ? '' : 'mt-3'}">
    ${main ? card(title, add) : `<div class="flex items-center justify-between mb-1.5"><div class="text-sm text-slate-500">${title}</div>${add}</div>`}
    ${items.length ? `<div class="grid grid-cols-3 gap-1.5">${items.map((p, i) => `
      <div class="relative">
        <a href="${esc(full(p.url))}" target="sic-view" rel="noopener"><img src="${esc(thumb(p.url))}" loading="lazy" alt="" class="w-full aspect-square object-cover rounded-lg bg-slate-100"></a>
        ${can ? `<button data-photo-del="${esc(key)}" data-i="${i}" class="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/50 text-white text-xs" title="拿掉">✕</button>` : ''}
      </div>`).join('')}</div>` : '<div class="text-xs text-slate-400">还没有照片</div>'}
  </div>`;
}
function renderPhotos() {
  const html = onlySpecial(date) ? '' : photoBlock(date, true);
  $('photos').classList.toggle('hidden', !html);
  $('photos').innerHTML = html;
}
// 手机拍的照片很大：先在手机缩小到长边 1600、JPG，再上传（省流量也省 Cloudinary 的空间）
async function shrink(file) {
  try {
    const img = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise(r => c.toBlob(b => r(b || file), 'image/jpeg', 0.82));
  } catch { return file; }
}
document.addEventListener('change', async e => {
  const inp = e.target.closest?.('[data-photo-up]'); if (!inp || !inp.files.length) return;
  const key = inp.dataset.photoUp, files = [...inp.files];
  const txt = inp.closest('label').querySelector('span');
  const by = window.sicStaff?.me()?.name || '';
  const added = [];
  for (const [i, f] of files.entries()) {
    txt.textContent = `上传中 ${i + 1}/${files.length}…`;
    try {
      const fd = new FormData();
      fd.append('file', new File([await shrink(f)], `photo_${key}_${Date.now()}_${i}.jpg`, { type: 'image/jpeg' }));
      fd.append('upload_preset', 'ml_default');
      const r = await fetch('https://api.cloudinary.com/v1_1/dsfhilcgz/image/upload', { method: 'POST', body: fd }).then(x => x.json());
      if (!r.secure_url) throw new Error(r.error?.message || '上传失败');
      added.push({ url: r.secure_url, by, at: new Date().toISOString() });
    } catch (err) { console.error(err); alert(`第 ${i + 1} 张没上传到：${err.message}`); }
  }
  if (added.length) {
    try {
      await setDoc(doc(db, 'photos', key), { key, items: arrayUnion(...added), updatedAt: new Date().toISOString() }, { merge: true });
      (photos[key] ||= { items: [] }).items = [...(photos[key].items || []), ...added];
    } catch (err) { console.error(err); alert('照片上传了，但没记到资料库，检查一下网络。'); }
  }
  render();
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-photo-del]'); if (!b) return;
  if (!confirm('从 App 拿掉这张照片？')) return;
  const key = b.dataset.photoDel, items = [...(photos[key]?.items || [])];
  items.splice(Number(b.dataset.i), 1);
  try {
    await setDoc(doc(db, 'photos', key), { key, items, updatedAt: new Date().toISOString() }, { merge: true });
    photos[key].items = items;
    render();
  } catch (err) { console.error(err); alert('没拿掉，检查一下网络。'); }
});

// 电话登录好了 → 马上换成他的位子
document.addEventListener('sic-login', () => {
  try { me = localStorage.getItem('sicMyName') || ''; } catch { /* 没关系 */ }
  render();
});


load(true).catch(() => false).then(ok => ok && justRead() ? null : load()).catch(err => { console.error(err); if (!date) $('loading').textContent = '读取失败：' + (err.code || err.message); });
