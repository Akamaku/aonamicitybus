/**
 * 青波シティバス バスナビ 接近案内メール（Google Apps Script）
 *
 * 使い方
 * 1. Apps Script のプロジェクトにこのファイルの中身を貼り付ける
 *    （今の接近案内メールのプロジェクトに上書きすれば、ウェブアプリのURLは変わりません）
 * 2. エディタで関数「setup」を一度だけ実行する（権限の確認が出たら許可）
 *    → 登録データ用のスプレッドシートを作り、1分ごとの配信トリガーを設定します
 * 3. 「デプロイ」→「デプロイを管理」→ 鉛筆 → バージョン「新バージョン」→「デプロイ」
 *    （新しく作る場合は、種類「ウェブアプリ」、実行ユーザー「自分」、アクセス「全員」）
 * 4. URL が変わった場合は buslocation/index.html の MAIL_API（https://script.google.com/macros/s/…/exec）を書き換える
 *
 * 時刻表・号車は公開中のサイトの JSON を読みます（下の SITE）。
 */
const SITE = 'https://aonamicitybus.jp';
const TT_URL = SITE + '/timetable/tt.json';
const UNYO_URL = SITE + '/buslocation/unyo.json';
const TZ = 'Asia/Tokyo';
const TOKEN_DAYS = 30;
const WD = ['日', '月', '火', '水', '木', '金', '土'];

// ---------- ウェブアプリ ----------
function doGet() { return json_({ ok: true, service: 'busnavi-mail' }); }

function doPost(e) {
  let p = {};
  try { p = JSON.parse(e.postData.contents || '{}'); } catch (err) { return json_({ ok: false, error: '形式が正しくありません' }); }
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    switch (p.action) {
      case 'signup': return json_(signup_(p));
      case 'auth': return json_(auth_(p));
      case 'logout': return json_(logout_(p));
      case 'list': return json_(list_(p));
      case 'register': return json_(register_(p));
      case 'delete': return json_(remove_(p));
      default: return json_({ ok: false, error: '不明な操作です' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally { lock.releaseLock(); }
}

// ---------- アカウント ----------
function signup_(p) {
  const email = normEmail_(p.email), pass = String(p.pass || '');
  if (!email) return { ok: false, error: 'メールアドレスが正しくありません' };
  if (pass.length < 8) return { ok: false, error: 'パスワードは8文字以上にしてください' };
  const sh = sheet_('users', ['email', 'salt', 'hash', 'created']);
  if (findRow_(sh, 0, email) > 0) return { ok: false, error: 'このメールアドレスはすでに登録されています' };
  const salt = Utilities.getUuid();
  sh.appendRow([email, salt, hash_(salt, pass), new Date()]);
  return { ok: true, email, token: newToken_(email) };
}
function auth_(p) {
  const email = normEmail_(p.email), pass = String(p.pass || '');
  const sh = sheet_('users', ['email', 'salt', 'hash', 'created']);
  const r = findRow_(sh, 0, email);
  if (r < 0) return { ok: false, error: 'メールアドレスかパスワードが違います' };
  const [, salt, h] = sh.getRange(r, 1, 1, 3).getValues()[0];
  if (hash_(salt, pass) !== h) return { ok: false, error: 'メールアドレスかパスワードが違います' };
  return { ok: true, email, token: newToken_(email) };
}
function logout_(p) { PropertiesService.getScriptProperties().deleteProperty('tok_' + p.token); return { ok: true }; }
function who_(p) {
  const v = PropertiesService.getScriptProperties().getProperty('tok_' + String(p.token || ''));
  if (!v) return null;
  const [email, exp] = v.split('|');
  if (Number(exp) < Date.now()) return null;
  return email;
}
function newToken_(email) {
  const t = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty('tok_' + t, email + '|' + (Date.now() + TOKEN_DAYS * 864e5));
  return t;
}

// ---------- 登録 ----------
const REG_HEAD = ['id', 'email', 'stop', 'plat', 'dests', 'time', 'lead', 'days', 'route', 'dest', 'created', 'lastSent'];
function list_(p) {
  const email = who_(p); if (!email) return { ok: false, error: 'ログインし直してください', relogin: true };
  const sh = sheet_('regs', REG_HEAD);
  const rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, REG_HEAD.length).getValues() : [];
  return { ok: true, list: rows.filter(r => r[1] === email).map(r => ({ id: r[0], stop: r[2], plat: r[3], time: r[5], lead: r[6], days: JSON.parse(r[7] || '[]'), route: r[8], dest: r[9] })) };
}
function register_(p) {
  const email = who_(p); if (!email) return { ok: false, error: 'ログインし直してください', relogin: true };
  const time = String(p.time || ''); if (!/^\d{1,2}:\d{2}$/.test(time)) return { ok: false, error: '便の時刻が正しくありません' };
  const lead = Math.max(1, Math.min(30, Number(p.lead) || 10));
  const days = (p.days || []).filter(d => WD.indexOf(d) >= 0); if (!days.length) return { ok: false, error: '曜日を選んでください' };
  const dests = (p.dests || []).map(x => [Number(x[0]), Number(x[1])]).filter(x => x.every(isFinite));
  if (!dests.length || !p.stop) return { ok: false, error: '停留所とのりばを選んでください' };
  const sh = sheet_('regs', REG_HEAD);
  const mine = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().filter(r => r[1] === email).length : 0;
  if (mine >= 20) return { ok: false, error: '登録は1人20件までです' };
  const id = Utilities.getUuid().slice(0, 8);
  sh.appendRow([id, email, String(p.stop), String(p.plat || ''), JSON.stringify(dests), time, lead, JSON.stringify(days), String(p.route || ''), String(p.dest || ''), new Date(), '']);
  return { ok: true, id };
}
function remove_(p) {
  const email = who_(p); if (!email) return { ok: false, error: 'ログインし直してください', relogin: true };
  const sh = sheet_('regs', REG_HEAD);
  const r = findRow_(sh, 0, String(p.id));
  if (r < 0) return { ok: false, error: '見つかりません' };
  if (sh.getRange(r, 2).getValue() !== email) return { ok: false, error: '削除できません' };
  sh.deleteRow(r);
  return { ok: true };
}

// ---------- 配信（1分ごと） ----------
function setup() {
  sheet_('users', ['email', 'salt', 'hash', 'created']);
  sheet_('regs', REG_HEAD);
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'tick').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(1).create();
  Logger.log('準備ができました。スプレッドシート: ' + getSS_().getUrl());
}

function tick() {
  const sh = sheet_('regs', REG_HEAD);
  if (sh.getLastRow() < 2) return;
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, REG_HEAD.length).getValues();
  // いまの時刻（4時前は前日のダイヤの24時台以降）
  const now = new Date();
  let m = Number(Utilities.formatDate(now, TZ, 'H')) * 60 + Number(Utilities.formatDate(now, TZ, 'm'));
  const base = new Date(now.getTime());
  if (m < 240) { m += 1440; base.setTime(base.getTime() - 864e5); }
  const wdName = WD[Number(Utilities.formatDate(base, TZ, 'u')) % 7];
  const dayType = wdName === '日' ? 'ho' : wdName === '土' ? 'sa' : 'wd';
  const dateKey = Utilities.formatDate(base, TZ, 'yyyy-MM-dd');
  const due = [];
  rows.forEach((r, i) => {
    if (JSON.parse(r[7] || '[]').indexOf(wdName) < 0) return;
    if (String(r[11]) === dateKey) return;
    let [hh, mm] = String(r[5]).split(':').map(Number); let tm = hh * 60 + mm; if (tm < 240) tm += 1440;
    if (m >= tm - Number(r[6]) && m < tm) due.push({ i, r, tm });
  });
  if (!due.length) return;
  const T = getJson_(TT_URL), U = getJson_(UNYO_URL, true);
  due.forEach(({ i, r, tm }) => {
    const hit = findTrip_(T, JSON.parse(r[4]), dayType, tm);
    sh.getRange(i + 2, 12).setValue(dateKey);
    if (!hit) return; // その日は運行のない便
    const { d, tr, k } = hit;
    const N = T.names, at = q => tr[0] + d.o[q] - d.o[tr[1]];
    let pos = null; for (let q = tr[1]; q <= tr[2]; q++) if (at(q) <= m) pos = q;
    const away = pos == null ? null : k - pos;
    const car = carOf_(U, hit.di, tr, dayType);
    const lb = label_(d, tr), dest = N[d.s[tr[2]]];
    const where = pos == null ? `まだ始発の${N[d.s[tr[1]]]}を出ていません（${hm_(tr[0])}発）。` : away <= 0 ? 'まもなく到着します。' : `いま ${away}つ前の停留所（${N[d.s[pos]]}付近）を走っています。`;
    const subj = `【青波シティバス】${r[2]} ${hm_(tm)}発のバスがあと約${tm - m}分で来ます`;
    const body = [
      `${r[2]}（${r[3]}）${hm_(tm)}発`,
      `[${lb}] ${dest}行${car ? '　' + car[0] + '号車' : ''}`,
      '',
      `あと約${tm - m}分で到着する予定です。`, where,
      '',
      '※時刻表どおりに走っているものとしてお知らせしています。',
      '※配信の停止・変更はバスナビの「接近案内メール」からできます。',
      SITE + '/buslocation/#mail'
    ].join('\n');
    try { MailApp.sendEmail(String(r[1]), subj, body, { name: '青波シティバス バスナビ' }); } catch (err) { console.error(err); }
  });
}

function findTrip_(T, dests, dayType, tm) {
  for (const [di, k] of dests) {
    const d = T.dirs[di]; if (!d) continue;
    for (const tr of d.t[dayType] || []) {
      if (k < tr[1] || k >= tr[2]) continue;
      if (tr[0] + d.o[k] - d.o[tr[1]] === tm) return { di, d, tr, k };
    }
  }
  return null;
}
function carOf_(U, di, tr, day) {
  const L = (U && U.d && U.d[day] && U.d[day][di]) || [];
  for (const x of L) if (x[0] === tr[0] && x[1] === tr[1]) return U.v[x[2]];
  return null;
}
function label_(d, tr) { let n = d.ln || d.n; if (tr[3] === 1 && d.a !== 'chashinai' && !/A$/.test(n)) n += 'A'; return n; }
function hm_(m) { return Math.floor(m / 60) % 24 + ':' + ('0' + (m % 60)).slice(-2); }

// ---------- 共通 ----------
function getJson_(url, optional) {
  const c = CacheService.getScriptCache(), key = 'j_' + url;
  const parts = c.get(key + '_n');
  if (parts) { let s = ''; for (let i = 0; i < Number(parts); i++) s += c.get(key + '_' + i) || ''; try { return JSON.parse(s); } catch (e) { } }
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) { if (optional) return null; throw new Error('時刻表を読み込めません: ' + url); }
  const s = res.getContentText();
  const n = Math.ceil(s.length / 90000), o = {};
  for (let i = 0; i < n; i++) o[key + '_' + i] = s.slice(i * 90000, (i + 1) * 90000);
  o[key + '_n'] = String(n);
  try { c.putAll(o, 3600); } catch (e) { }
  return JSON.parse(s);
}
function getSS_() {
  const p = PropertiesService.getScriptProperties(); const id = p.getProperty('SSID');
  if (id) { try { return SpreadsheetApp.openById(id); } catch (e) { } }
  const ss = SpreadsheetApp.create('青波シティバス 接近案内メール 登録データ');
  p.setProperty('SSID', ss.getId()); return ss;
}
function sheet_(name, head) {
  const ss = getSS_(); let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(head); sh.setFrozenRows(1); }
  return sh;
}
function findRow_(sh, col, val) {
  const n = sh.getLastRow(); if (n < 2) return -1;
  const v = sh.getRange(2, col + 1, n - 1, 1).getValues();
  for (let i = 0; i < v.length; i++) if (String(v[i][0]) === String(val)) return i + 2;
  return -1;
}
function hash_(salt, pass) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + pass, Utilities.Charset.UTF_8));
}
function normEmail_(e) { e = String(e || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : ''; }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
