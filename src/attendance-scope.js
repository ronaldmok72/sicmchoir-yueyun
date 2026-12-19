// 出席统计的口径（2026-12-16 20:27 Ronald：「弥撒不用算~算练习」）
// ① 算进来的场次：只算练歌（弥撒、其他活动都不算）
// ② 有点名的场次以点名为准：没被点到名的人算进分母、当缺席（在 App 按「不来」的算请假）
// ③ 只有投票没点名的练歌场次以投票为准：会来=出席、不来=请假、没投=缺席
// ④ 一场记录都没有的场次（没点名、也没人投票）不算进分母，另外列出来提醒补点名
// ⑤ 只算到今天为止：未来的场次不先扣缺席
// ⑥ 宣布取消的场次不算（App 里在「这台弥撒」按「这次没有练习」= off；已核实取消的写在下面 CANCELLED）
// ⑦ 今天这一场还没点名就先不算（今晚的练歌不该先扣大家缺席），点了名就照算
// 点名页画面上的「自动缺席」规则（11/22 起）不变；这里只是统计怎么算。
// 不 import 任何东西，浏览器和 node 都能跑（方便核对数字）。

export const SCOPE_KINDS = ['practice'];
export const SCOPE_TXT = '练歌';
export const SCOPE_PTS = { P: 1, T: 0.8, L: 0.1, A: 0 };
export const KIND_TXT = { mass: '弥撒', practice: '练歌', other: '其他活动' };

// 已取消的场次：取消的那一次不算进分母（投票留着，恢复就自己回来）
// 2026-12-03 练歌：当晚 Chris 入院，Agnes 16:03 在「SIC乐韵歌咏团」群通知「今晚8pm的歌咏练习被迫取消」
//（2026-12-16 21:35 在群组里核到原话）
export const CANCELLED = {
  '2026-12-03_practice': '练歌已取消（当晚 Chris 入院，Agnes 在群里通知）',
};

// 这段时间该算的场次：回 { sessions, skipped }
//   sessions：算进分母的场次（含 rolled：有没有点名）
//   skipped：一场记录都没有的场次（不扣任何人的分，只列出来提醒补点名）
export function buildSessions({ events = {}, votes = {}, rsvp = {}, masses = {}, from = '0000', to = '9999', today = '', kind = '', cancelled = CANCELLED }) {
  const end = today && today < to ? today : to;
  const ok = d => !!d && d >= from && d <= end;
  const kinds = kind ? [kind] : SCOPE_KINDS;     // 没指定就照正式口径（只算练歌）
  const want = k => kinds.includes(k);
  const out = [], skipped = [], gone = [], seen = new Set();
  const votesOf = id => votes[id] || {};

  // ① 有点名记录（marks 有东西）的场次
  Object.entries(events).forEach(([id, e]) => {
    if (!e || !ok(e.date) || !want(e.kind)) return;
    seen.add(e.date + '_' + e.kind);
    const rolled = Object.keys(e.marks || {}).length > 0;
    const s = { id, date: e.date, kind: e.kind, title: e.title || KIND_TXT[e.kind] || '', rolled, votes: votesOf(id), ev: e };
    const why = cancelled[id];
    if (why) { gone.push({ ...s, why }); return; }                              // 取消了：不算进分母
    if (!rolled && !Object.keys(s.votes).length) { skipped.push(s); return; }   // 开了点名档但什么都没点：当没有记录
    out.push(s);
  });

  // ② 练歌／弥撒：App 上有人按了会来／不来，但还没点名
  Object.entries(rsvp).forEach(([id, r]) => {
    if (!r || r.extra) return;                          // 特别练习算「其他活动」
    if (r.off) {                                        // 在「这台弥撒」按了「这次没有练习」：取消了，不算
      const k0 = r.kind || (id.endsWith('_mass') ? 'mass' : 'practice');
      const d0 = r.date || id.slice(0, 10);
      if (ok(d0) && want(k0)) gone.push({ id: d0 + '_' + k0, date: d0, kind: k0, title: KIND_TXT[k0] || '', rolled: false, votes: r.votes || {}, ev: null, why: r.reason || '已取消（这次没有练习）' });
      return;
    }
    const k = r.kind || (id.endsWith('_mass') ? 'mass' : 'practice');
    const d = r.date || id.slice(0, 10);
    if (!ok(d) || !want(k) || seen.has(d + '_' + k)) return;
    seen.add(d + '_' + k);
    const v = r.votes || {};
    if (!Object.keys(v).length) return;                 // 没人投 = 没有记录
    const sid = d + '_' + k;
    const why = cancelled[sid];
    const s = { id: sid, date: d, kind: k, title: KIND_TXT[k] || '', rolled: false, votes: v, ev: events[sid] || null };
    if (why) { gone.push({ ...s, why }); return; }
    out.push(s);
  });

  // ③ 弥撒：排了歌就有这一台（婚礼弥撒也算一台，同一天只算一次）
  if (want('mass')) Object.entries(masses).forEach(([mid, m]) => {
    const d = (m && m.date) || mid.slice(0, 10);
    if (!ok(d) || seen.has(d + '_mass')) return;
    seen.add(d + '_mass');
    const ev = events[d + '_mass'] || null;
    const v = votesOf(d + '_mass');
    const s = { id: d + '_mass', date: d, kind: 'mass', title: (m && m.title) || '弥撒', rolled: Object.keys(ev?.marks || {}).length > 0, votes: v, ev };
    if (!s.rolled && !Object.keys(v).length) { skipped.push(s); return; }
    out.push(s);
  });

  // 今天这一场还没点名：先不算，免得把今晚的练歌算成缺席
  const pending = out.filter(s => today && s.date === today && !s.rolled);
  const fin = out.filter(s => !pending.includes(s));
  fin.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
  skipped.sort((a, b) => a.date.localeCompare(b.date));
  gone.sort((a, b) => a.date.localeCompare(b.date));
  pending.sort((a, b) => a.date.localeCompare(b.date));
  return { sessions: fin, skipped, cancelled: gone, pending };
}

// 一次点名里，这个人算什么：P/T/L/A；rolled 但没名字 = 缺席；没点名就看投票
export function markIn(s, id) {
  const m = s.ev?.marks?.[id];
  if (m) return m;
  const v = s.votes?.[id];
  if (s.rolled) return v === 'N' ? 'L' : 'A';           // 点了名却没这个人 → 缺席（按了不来 → 请假）
  if (v === 'Y') return 'P';
  if (v === 'N') return 'L';
  return 'A';                                            // 没点名也没投票 → 缺席（Ronald 12/16：没点到名算缺勤）
}

// 每个人一行：{ id, name, gone, c:{P,T,L,A,miss}, att, n, score, pct }
export function tally(sessions, ids, nameOf = {}, active = new Set()) {
  const n = sessions.length;
  const alive = active instanceof Set ? active : new Set(active || []);
  return ids.map(id => {
    const c = { P: 0, T: 0, L: 0, A: 0, miss: 0 };
    let score = 0;
    sessions.forEach(s => {
      const k = markIn(s, id);
      c[k]++;
      const marked = !!s.ev?.marks?.[id];
      if (s.rolled && !marked && k === 'A') c.miss++;    // 点了名但没点到这个人
      score += marked && s.ev?.pts && id in s.ev.pts ? s.ev.pts[id] : SCOPE_PTS[k];
    });
    const att = c.P + c.T;
    return {
      id, name: nameOf[id] || '（已离团）', gone: !alive.has(id), c, att, n,
      score: Math.round(score * 10) / 10,
      pct: n ? Math.round(att / n * 100) : 0,
    };
  });
}
