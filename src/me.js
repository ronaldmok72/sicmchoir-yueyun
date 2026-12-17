// 我的资料：一打开先看到自己的资料、出席、测验；按「修改资料」才出现表格。团员自己改名字（至少有圣名）、全名、电话；名单上本来就有他的话，自己合并
// 改名字时，职务表、座位表、婚礼名单上的旧名字一起改（members-common.js）
import { collection, doc, updateDoc, query, where, documentId } from "https://www.gstatic.com/firebasejs/12.12.1/firebase-firestore.js";
import { db, getDocs, getDoc, history, RESULTS } from "./firebase.js";
import { renameEverywhere, mergeMembers, lookAlikes } from "./members-common.js";
import { fmtPts, OFFICIAL_FROM } from "./checkin-common.js";
import { buildSessions, tally } from "./attendance-scope.js";
import { VOICE_NAME, normVoice } from "./people.js";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const gate = window.sicStaff;
const f = $('f');
let members = null, me = null;
// 全团名单只有要用才读（自己注册的新团员找「名单上本来就有你吗」、改名字查有没有同名）——以前每次打开都整份读
const allMembers = async () => members ||= (await getDocs(collection(db, 'members'))).docs.map(d => ({ id: d.id, ...d.data() }));
const pad = n => String(n).padStart(2, '0');
const MDAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
f.bm.innerHTML = '<option value="">月</option>' + MDAYS.map((_, i) => `<option value="${pad(i + 1)}">${i + 1} 月</option>`).join('');
f.bd.innerHTML = '<option value="">日</option>' + Array.from({ length: 31 }, (_, i) => `<option value="${pad(i + 1)}">${i + 1} 日</option>`).join('');

const err = msg => { $('err').textContent = msg; $('err').classList.toggle('hidden', !msg); };
const ok = msg => { $('ok').textContent = msg; $('ok').classList.toggle('hidden', !msg); };

async function load() {
  const who = gate.me();
  $('status').classList.add('hidden');
  $('need-login').classList.toggle('hidden', !!who);
  $('body').classList.toggle('hidden', !who);
  if (!who) return;
  members = null;
  const mine = await getDoc(doc(db, 'members', who.id));
  me = mine.exists() ? { id: mine.id, ...mine.data() } : null;
  if (!me) { gate.logout(); return load(); }
  fillForm();
  renderView();
  const miss = [!me.cname && !me.noCname && '中文全名', !me.birthday && '生日'].filter(Boolean);
  $('need-box').classList.toggle('hidden', !miss.length);
  $('need-box').innerHTML = miss.length ? `👉 还差：${miss.join('、')}。 <button type="button" id="need-go" class="font-semibold underline">现在去填 ›</button>` : '';
  $('need-go')?.addEventListener('click', () => editing(true));
  renderMerge().catch(x => console.error(x));
  renderAttendance().catch(x => { console.error(x); $('my-att-list').textContent = '读不到出席记录。'; });
  renderQuiz().catch(x => console.error(x));
  renderTodos(10 * 60e3);
}

// ───────── 我的会议待办（执委会议分给我的）─────────
// 只看得到写着自己名字的那几件；做完自己打勾，执委专区那边同一件一起打勾
const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDay = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return isoDay(new Date(y, m - 1, d + n)); };
const mdTxt = iso => iso ? `${+iso.slice(5, 7)}月${+iso.slice(8, 10)}日` : '';
const plainT = s => String(s || '').replace(/\*\*/g, '');
let TODOS = [];
async function renderTodos(maxAge) {
  const box = $('my-todos');
  let c = null;
  try { c = await gate.myTodos(maxAge); } catch { c = gate.myTodosCached(); }
  TODOS = c?.list || [];
  box.classList.toggle('hidden', !TODOS.length);
  if (!TODOS.length) return;
  const today = isoDay();
  const open = TODOS.filter(t => !t.done).sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
  const done = TODOS.filter(t => t.done);
  const line = t => {
    const k = TODOS.indexOf(t);
    const left = t.due ? Math.round((Date.parse(t.due) - Date.parse(today)) / 864e5) : null;
    const late = !t.done && left !== null && left < 0, near = !t.done && left !== null && left >= 0 && left <= 3;
    const tag = !t.due ? '' : late ? `🔴 ${mdTxt(t.due)}前（过期了）` : near ? `🟡 ${mdTxt(t.due)}前（${left ? `还有 ${left} 天` : '今天到期'}）` : `⏰ ${mdTxt(t.due)}前`;
    return `
      <div class="flex items-start gap-2.5 rounded-xl px-3 py-2 ${near ? 'bg-amber-500/10 border border-amber-500/30' : late ? '' : 'bg-white/5'}" ${late ? 'style="background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.35)"' : ''}>
        <input type="checkbox" data-todo="${k}" class="mt-1 h-4 w-4 shrink-0" ${t.done ? 'checked' : ''}>
        <div class="min-w-0 flex-1">
          <div class="text-sm ${t.done ? 'line-through text-zinc-500' : 'text-white'}">${esc(plainT(t.t))}</div>
          <div class="mt-0.5 flex flex-wrap gap-x-2 text-xs text-zinc-400">
            ${tag ? `<span class="${late ? 'text-red-400 font-semibold' : near ? 'text-amber-300 font-semibold' : ''}">${tag}</span>` : ''}
            ${t.who ? `<span>👤 ${esc(t.who)}</span>` : ''}
            <span>来自 ${esc(t.title)}（${mdTxt(t.date)}）</span>
          </div>
          ${!t.done && t.due && left >= 0 ? `<button type="button" data-cal="${k}" class="mt-1 text-xs text-indigo-300 hover:text-white">📅 加进手机日历（${left >= 1 ? '前一天早上提醒' : '今天早上'}）</button>` : ''}
        </div>
      </div>`;
  };
  box.innerHTML = `
    <div class="flex items-center gap-2">
      <div class="flex-1 font-semibold text-white">📋 我的会议待办</div>
      <button type="button" data-todo-reload class="text-xs text-zinc-500 hover:text-white">↻ 重新整理</button>
    </div>
    <div class="text-[11px] text-zinc-500">执委会议分给你的事。做完了自己打勾，执委专区那边也会一起打勾。</div>
    ${open.length ? `<div class="space-y-1.5">${open.map(line).join('')}</div>` : '<div class="text-sm text-emerald-400">全部做完了 ✅</div>'}
    ${done.length ? `<details class="pt-1"><summary class="text-xs text-zinc-500 cursor-pointer">做完了 ${done.length} 件</summary><div class="mt-1.5 space-y-1.5">${done.map(line).join('')}</div></details>` : ''}`;
}

// 加进日历：iPhone／Mac 下载一个日历档（自带前一天早上 9 点提醒）；其他手机开 Google 日历（前一天早上 9 点的提醒事项）
const isApple = () => /iPad|iPhone|iPod|Macintosh/.test(navigator.userAgent);
const ymd8 = iso => iso.replace(/-/g, '');
function addToCalendar(t) {
  const text = plainT(t.t), title = `乐韵待办到期：${text}`, note = `来自 ${t.title}（${mdTxt(t.date)}）`;
  if (isApple()) {
    const e = s => String(s).replace(/\\/g, '\\\\').replace(/[,;]/g, m => '\\' + m).replace(/\n/g, '\\n');
    const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SIC Yueyun//Todo//ZH', 'BEGIN:VEVENT',
      `UID:${t.m}-${t.i}@sicmchoir-yueyun`, `DTSTAMP:${now}`,
      `DTSTART;VALUE=DATE:${ymd8(t.due)}`, `DTEND;VALUE=DATE:${ymd8(addDay(t.due, 1))}`,
      `SUMMARY:${e(title)}`, `DESCRIPTION:${e(note)}`,
      'BEGIN:VALARM', 'TRIGGER:-PT15H', 'ACTION:DISPLAY', `DESCRIPTION:${e('明天到期：' + text)}`, 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar;charset=utf-8' }));
    if (!/iPad|iPhone|iPod/.test(navigator.userAgent)) a.download = 'yueyun-todo.ics';   // iPhone 不加：直接跳出「加入日历」
    document.body.appendChild(a); a.click(); a.remove();
    return;
  }
  const day = t.due > isoDay() ? addDay(t.due, -1) : t.due;
  const u = new URL('https://calendar.google.com/calendar/render');
  u.searchParams.set('action', 'TEMPLATE');
  u.searchParams.set('text', day === t.due ? `⏰ 今天到期：${text}` : `⏰ 明天到期：${text}`);
  u.searchParams.set('dates', `${ymd8(day)}T090000/${ymd8(day)}T091500`);
  u.searchParams.set('ctz', 'Asia/Kuala_Lumpur');
  u.searchParams.set('details', `${note}\n乐韵 App → 我的资料 → 我的会议待办`);
  window.open(u.toString(), 'sic-view');
}

$('my-todos').addEventListener('click', e => {
  if (e.target.closest('[data-todo-reload]')) { renderTodos(0); return; }
  const b = e.target.closest('[data-cal]');
  if (b) addToCalendar(TODOS[+b.dataset.cal]);
});
$('my-todos').addEventListener('change', async e => {
  const c = e.target.closest('[data-todo]');
  const t = c && TODOS[+c.dataset.todo];
  if (!t) return;
  c.disabled = true;
  try {
    const { status, j } = await gate.staffCall('myTodoDone', { m: t.m, i: t.i, done: c.checked });
    if (status !== 200) alert(j.error || '没改到，请再试一次。');
  } catch { alert('连不上，检查一下网络再试。'); }
  renderTodos(0);
});

function fillForm() {
  f.name.value = me.name;
  f.fullName.value = me.fullName || '';
  // 中文名：还没填的，先从全名里的中文字带出来
  f.cname.value = me.cname || (String(me.fullName || '').match(/[\u4e00-\u9fff]{2,5}/) || [''])[0];
  f.noCname.checked = !!me.noCname;
  cnameState();
  [f.bm.value, f.bd.value] = me.birthday ? me.birthday.split('-') : ['', ''];
  $('phone-now').textContent = me.phoneTail ? `…${me.phoneTail}` : '还没登记';
  nameTip();
}

// 只看的那一块：填了才显示的（全名、声部、披肩）没有就不列
function renderView() {
  const row = (k, v, always) => (v || always) ? `<div class="flex items-baseline gap-3 py-2"><span class="w-16 shrink-0 text-zinc-500">${k}</span><span class="flex-1 min-w-0 ${v ? 'text-white' : 'text-zinc-600'}">${esc(v || '还没填')}</span></div>` : '';
  const b = me.birthday ? me.birthday.split('-').map(Number) : null, v = normVoice(me.voice);
  $('view-rows').innerHTML = row('名字', me.name, true)
    + row('全名', me.fullName !== me.name && me.fullName)
    + row('中文名', me.cname || (me.noCname && '没有中文名'), true)
    + row('生日', b && `${b[0]} 月 ${b[1]} 日`, true)
    + row('电话', me.phoneTail && `…${me.phoneTail}`, true)
    + row('声部', v && VOICE_NAME[v])
    + row('披肩号码', me.cape && `#${me.cape}`);
}

function editing(on) {
  err('');
  if (on) ok('');
  f.classList.toggle('hidden', !on);
  $('view-box').classList.toggle('hidden', on);
  if (on) window.scrollTo(0, 0);
}
$('btn-edit').addEventListener('click', () => editing(true));
$('btn-cancel').addEventListener('click', () => { fillForm(); f.phone.value = ''; $('phone-box').classList.add('hidden'); editing(false); });

// 我的出席：今年，再按季看；跟点名页同一套口径（只算练歌；没被点到名算缺席）
async function renderAttendance() {
  const now = new Date(), y = now.getFullYear(), today = `${y}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const since = c => history(c).catch(() => ({ docs: [] }));   // 旧的用手机记着的，最近 45 天读最新
  const [at, rv, cfg] = await Promise.all([since('attendance'), since('rsvp'), getDoc(doc(db, 'config', 'attendance')).catch(() => null)]);
  const rsvp = Object.fromEntries(rv.docs.map(d => [d.id, d.data()]));
  const votes = Object.fromEntries(Object.entries(rsvp).map(([id, r]) => [id, r.votes || {}]));
  const events = Object.fromEntries(at.docs.map(d => [d.id, d.data()]));
  // 2027-01-01 起正式算，之前试行的不算进去
  const official = today >= OFFICIAL_FROM;
  if (official) $('my-att-note')?.remove();
  const need = cfg?.data?.()?.need || 7;
  const mine = new Set([me.id]);
  const line = (label, from, to, want) => {
    const { sessions } = buildSessions({ events, votes, rsvp, from, to, today });
    if (!sessions.length) return '';
    const [r] = tally(sessions, [me.id], {}, mine);
    return `<div class="py-2">
      <div class="flex items-baseline justify-between gap-2"><span class="text-zinc-200">${esc(label)}</span><span class="text-white font-semibold">${fmtPts(r.score)}<span class="text-xs font-normal text-zinc-500"> / ${want} 分</span></span></div>
      <div class="text-xs text-zinc-500 mt-0.5">出席 ${r.att} / ${r.n} 次（${r.pct}%）${r.c.T ? ` · 迟到或早退 ${r.c.T}` : ''} · 请假 ${r.c.L} · 缺席 ${r.c.A}</div>
    </div>`;
  };
  const yearFrom = official && OFFICIAL_FROM > `${y}-01-01` ? OFFICIAL_FROM : `${y}-01-01`;
  const year = line(`今年 ${y}`, yearFrom, `${y}-12-31`, need * 4);
  if (!year) { $('my-att-list').textContent = '今年还没有该算的场次。'; return; }
  const quarters = [4, 3, 2, 1].map(n => {
    const m1 = (n - 1) * 3 + 1;
    return line(`第 ${n} 季（${m1}–${n * 3} 月）`, `${y}-${pad(m1)}-01`, `${y}-${pad(n * 3)}-31`, need);
  }).join('');
  $('my-att-list').innerHTML = year + quarters;
}

// 我的测验：交过的看成绩（换手机也找得到），做到一半的接着做，有开给他的去做
async function renderQuiz() {
  const find = async (k, v) => (await getDocs(query(collection(db, RESULTS), where(k, '==', v)))).docs.map(d => d.data());
  let list = await find('memberId', me.id);
  if (!list.length) list = (await find('nameKey', me.name.trim().toLowerCase())).filter(r => !r.memberId);
  const at = r => r.createdAt?.toMillis?.() ?? (Date.parse(r.clientTime) || 0);
  const r = list.sort((a, b) => at(b) - at(a))[0];
  let halfway = false;
  try { halfway = !!localStorage.getItem('sicQuizDraft'); } catch { /* 没关系 */ }
  const open = await window.sicQuiz?.load();
  const box = $('my-quiz');
  const link = (t, h) => `<a href="${h}" class="block text-indigo-300 hover:text-white">${t} ›</a>`;
  if (r) box.innerHTML = `<div class="text-white font-semibold">📝 我的测验成绩</div><div class="text-zinc-300">${r.totalQuestions} 题答对 <b class="text-white">${r.totalCorrect}</b> 题</div>` + link('看详细成绩', 'quiz.html');
  else if (halfway) box.innerHTML = '<div class="text-white font-semibold">📝 测验</div>' + link('上次做到一半，接着做', 'quiz.html');
  else if (open) box.innerHTML = '<div class="text-white font-semibold">📝 测验</div>' + link('去做测验', 'quiz.html');
  box.classList.toggle('hidden', !r && !halfway && !open);
}

// 打勾「没有中文名」→ 中文名那格不用填
const cnameState = () => { f.cname.disabled = f.noCname.checked; if (f.noCname.checked) f.cname.value = ''; };
f.noCname.addEventListener('change', cnameState);

// 只有一个字（Mok、Kevin）→ 提醒加姓
function nameTip() {
  const v = f.name.value.trim();
  const one = v && !/\s/.test(v);
  $('name-tip').textContent = one ? `只有「${v}」，团里可能有同名的。加上姓或中文名会比较清楚，例如「${v} Tan」。` : '';
  $('name-tip').classList.toggle('hidden', !one);
}
f.name.addEventListener('input', nameTip);

// 名单上本来就有你（自己注册时没点到）：还没登记电话、名字第一个字一样的
async function renderMerge() {
  const cand = me.selfJoined && !me.pendingMerge ? lookAlikes(me, await allMembers()).filter(o => !o.phoneTail && !o.selfJoined) : [];
  const box = $('merge-box');
  box.classList.toggle('hidden', !cand.length);
  if (!cand.length) return;
  box.innerHTML = `
    <div class="text-amber-200 font-semibold">名单上本来就有你吗？</div>
    <div class="text-xs text-amber-100/80">歌咏团名单上本来就有下面这位。是你的话按「是我」，你的披肩、职务、点名记录就会连起来（只留一个名字）。</div>
    ${cand.map(o => `<button data-merge="${esc(o.id)}" class="w-full text-left rounded-xl bg-white/5 hover:bg-amber-500/20 px-4 py-2.5">
      <span class="text-white">${esc(o.name)}</span>${o.fullName ? `<span class="text-xs text-zinc-400">　${esc(o.fullName)}</span>` : ''}
      <span class="float-right text-amber-300 text-xs">是我 ›</span></button>`).join('')}`;
  box.querySelectorAll('[data-merge]').forEach(b => b.addEventListener('click', async () => {
    const o = members.find(m => m.id === b.dataset.merge);
    const name = me.name.length > o.name.length ? me.name : o.name;
    if (!confirm(`「${o.name}」就是我，合并成一个（叫「${name}」）？`)) return;
    b.disabled = true;
    try {
      const m = await mergeMembers(db, o.id, me.id, name);
      gate.setMe(m);
      ok(`✅ 合并好了，现在是「${m.name}」`);
      await load();
    } catch (x) {
      // 团员改不到别人那一笔（资料库锁着）→ 先记下来，管理员打开团员名单时自动合并
      if (x.code !== 'permission-denied') { console.error(x); alert('合并失败：' + (x.code || x.message)); b.disabled = false; return; }
      try {
        await updateDoc(doc(db, 'members', me.id), { pendingMerge: { into: o.id, name }, updatedAt: new Date().toISOString() });
        ok(`✅ 收到了。管理员打开团员名单时会自动跟「${o.name}」连起来（之后要用电话再登录一次）。`);
        await load();
      } catch (y) { console.error(y); alert('没送出：' + (y.code || y.message)); b.disabled = false; }
    }
  }));
}

$('btn-phone').addEventListener('click', () => { $('phone-box').classList.toggle('hidden'); f.phone.focus(); });

f.addEventListener('submit', async e => {
  e.preventDefault();
  err(''); ok('');
  const name = f.name.value.trim(), fullName = f.fullName.value.trim(), phone = f.phone.value.trim();
  const cname = f.cname.value.replace(/\s+/g, ''), noCname = f.noCname.checked;
  if (!name) return err('名字不能空');
  if (!cname && !noCname) return err('请填中文全名；真的没有中文名的话，打勾「我没有中文名」。');
  if (name.toLowerCase() !== me.name.trim().toLowerCase() && (await allMembers()).some(m => m.id !== me.id && m.name.trim().toLowerCase() === name.toLowerCase())) return err(`名单上已经有「${name}」了。加上姓或中文名区别一下。`);
  const bm = f.bm.value, bd = f.bd.value;
  if (!bm !== !bd) return err('生日要月和日都选；不想填就两个都留空。');
  if (bm && +bd > MDAYS[+bm - 1]) return err(`${+bm} 月没有 ${+bd} 日，再看一下。`);
  const birthday = bm ? `${bm}-${bd}` : '';
  const p = { name, fullName, updatedAt: new Date().toISOString() };
  let ph = null;
  if (phone) {
    const n = gate.normPhone(phone);
    if (n.length < 10) return err('电话号码好像不完整');
    ph = { phoneHash: await gate.phoneHash(n), phoneTail: n.slice(-4) };
  }
  const b = $('btn-save');
  b.disabled = true; b.textContent = '保存中…';
  try {
    // 换电话：登录服务帮他换（要用现在的电话证明是他）
    if (ph) {
      const { status } = await gate.staffCall('setPhone', { id: me.id, ...ph });
      if (status === 409) { b.disabled = false; b.textContent = '保存'; return err('这个电话已经是别人登记的了。有问题请跟 Ronald 说。'); }
      if (status !== 200) throw new Error(status === 401 ? '要先用电话重新登录一次' : '电话没存到 ' + status);
      p.phoneHash = ph.phoneHash;
    }
    await gate.withAuth(() => updateDoc(doc(db, 'members', me.id), { name, fullName, cname: noCname ? '' : cname, noCname, updatedAt: p.updatedAt }));
    // 生日分开存：万一没存到，名字那些还是存好了
    let bdayFail = false;
    if (birthday !== (me.birthday || '')) await gate.withAuth(() => updateDoc(doc(db, 'members', me.id), { birthday, updatedAt: p.updatedAt })).catch(x => { console.error(x); bdayFail = true; });
    try { localStorage.removeItem('sicMembersCache'); } catch { /* 没关系 */ }   // 首页的寿星、提醒马上换新的
    // 职务表、座位表里的名字也换掉；改不到（资料库锁着）→ 记下来，管理员打开团员名单时自动换
    if (name !== me.name) await renameEverywhere(db, me.name, name).catch(async x => {
      if (x.code !== 'permission-denied') throw x;
      await updateDoc(doc(db, 'members', me.id), { pendingRename: { from: me.pendingRename?.from || me.name, to: name } });
    });
    gate.setMe({ id: me.id, name, ...(p.phoneHash ? { phoneHash: p.phoneHash } : {}) });   // 换了电话 → 通行证也用新的
    f.phone.value = '';
    $('phone-box').classList.add('hidden');
    await load();
    if (bdayFail) err('名字存好了，生日没存到，过一会儿再试一次。'); else { editing(false); ok('✅ 保存好了'); }
  } catch (x) { console.error(x); err('没存到，检查一下网络再试。'); }
  b.disabled = false; b.textContent = '保存';
});

$('btn-login').addEventListener('click', () => window.sicLogin?.open());
document.addEventListener('sic-login', () => { window.sicLogin?.close(); load(); });
$('btn-logout').addEventListener('click', () => {
  if (!confirm('登出？这部手机就不会记得你是谁，后台也会锁回去（PIN、后台密码都要重输）。')) return;
  gate.logout();
  location.href = '/';
});

// 从「现在去补」那些连结过来（me.html#edit）：直接打开表格
load().then(() => { if (location.hash === '#edit' && me) editing(true); }).catch(x => { console.error(x); $('status').textContent = '读取失败，检查一下网络。'; });
