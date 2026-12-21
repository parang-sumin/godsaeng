/* ───────────── 앱 푸시 알림 (Firebase) ───────────── */

const FCM_PROJECT = 'godsaeng-233c4';
const D_HEAD = ['id', 'token', 'ua', 'created', 'lastOk'];

// sendMorningBrief → news.gs

function sendDueAlerts() {
  const t = tbl_(CONFIG.EVENT_SHEET, E_HEAD);
  const now = Date.now(), limit = now + CONFIG.ALERT_HOURS_BEFORE * 3600e3;
  const hits = t.rows().filter(r => r.id && !truthy_(r.deleted) && !truthy_(r.allDay) && r.notified !== 'Y' && (() => {
    const s = new Date(r.start).getTime(); return s > now && s <= limit;
  })());
  if (!hits.length) return;
  sendPush_('⏰ 곧 시작하는 일정', hits.map(r => '• ' + fmt_(new Date(r.start), 'HH:mm') + ' ' + r.title + (r.location ? ' (' + r.location + ')' : '')).join('\n'));
  hits.forEach(r => { r.notified = 'Y'; t.put(r); });
}

/** 편집기에서 한 번 실행: 앱 열쇠(APP_KEY) 만들기 + 카카오 설정 지우기. 실행 로그에 열쇠가 나옵니다. */
function setupApp() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('APP_KEY')) props.setProperty('APP_KEY', Utilities.getUuid().replace(/-/g, ''));
  ['KAKAO_REST_KEY', 'KAKAO_CLIENT_SECRET', 'KAKAO_REDIRECT_URI', 'KAKAO_ACCESS', 'KAKAO_ACCESS_EXP', 'KAKAO_REFRESH']
    .forEach(k => props.deleteProperty(k));
  tbl_('Devices', D_HEAD);
  Logger.log('APP_KEY = ' + props.getProperty('APP_KEY'));
}

/** 편집기에서 실행: 등록된 휴대폰으로 테스트 알림 */
function testPush() { Logger.log(sendPush_('🔔 갓생 앱 테스트', '알림이 잘 오고 있어요!')); }

function sendPush_(title, body, link) {
  const t = tbl_('Devices', D_HEAD);
  const devs = t.rows().filter(r => r.id && r.token);
  if (!devs.length) return '등록된 기기 없음';
  const token = ScriptApp.getOAuthToken();
  const out = [];
  devs.forEach(d => {
    const msg = {
      message: {
        token: d.token,
        data: { title: String(title), body: String(body || ''), link: String(link || '') },
        webpush: { headers: { Urgency: 'high', TTL: '43200' } },
      },
    };
    const res = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + FCM_PROJECT + '/messages:send', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token, 'x-goog-user-project': FCM_PROJECT },
      payload: JSON.stringify(msg),
    });
    const code = res.getResponseCode(), text = res.getContentText();
    if (code === 200) { d.lastOk = fmt_(new Date(), 'yyyy-MM-dd HH:mm'); t.put(d); out.push('ok'); }
    else if (code === 404 || /UNREGISTERED/.test(text)) { t.remove(d.id); out.push('removed'); }
    else { console.warn('푸시 실패 ' + code + ': ' + text); out.push('fail ' + code + ' ' + text.slice(0, 300)); }
  });
  return out.join(' | ');
}

/* 앱(GitHub Pages)에서 부르는 API: ?api=register&k=열쇠&token=... */
function api_(p) {
  const json = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  if (!keyOk_(p.k)) return json({ ok: false, error: 'key' });
  if (p.api === 'ping') return json({ ok: true });
  if (p.api === 'register' && p.token) {
    const t = tbl_('Devices', D_HEAD);
    const ex = t.rows().find(r => r.token === p.token);
    if (!ex) t.append({ id: Utilities.getUuid(), token: p.token, ua: String(p.ua || '').slice(0, 120), created: fmt_(new Date(), 'yyyy-MM-dd HH:mm') });
    return json({ ok: true, sent: sendPush_('✅ 알림 연결 완료', '이제 이 기기로 브리핑과 일정 알림이 와요.') });
  }
  if (p.api === 'page') {
    try { return json({ ok: true, html: appPage_(p.name, p) }); } catch (e) { return json({ ok: false, error: String(e.message || e) }); }
  }
  if (p.api === 'rpc') return json(rpcSafe_(p.fn, p.a ? JSON.parse(p.a) : []));
  return json({ ok: false, error: 'unknown' });
}

/* ── 빠른 화면: 앱(GitHub)이 화면 HTML과 데이터를 직접 받아감 ── */
const RPC_OK_ = ['getBoard', 'updateStatus', 'addTask', 'updateTask', 'hideTask', 'restoreTask', 'addEvent', 'updateEvent', 'addProject', 'updateProject', 'deleteProject', 'syncTasks', 'markMail', 'mailToTask', 'addMemo', 'updateMemo', 'deleteMemo', 'deleteEvent', 'composeMail', 'saveDraft', 'setSupport', 'nextLesson', 'reviewCard', 'makeLangNow'];
function appPage_(name, p) {
  if (name === 'kanban') return HtmlService.createHtmlOutputFromFile('Index').getContent();
  if (name === 'brief') return briefPage_(p.d).getContent();
  if (name === 'lang') return langPage_(p.k).getContent();
  if (name === 'support') return supportPage_(p.k).getContent();
  throw new Error('없는 화면: ' + name);
}
function rpcSafe_(fn, args) {
  if (RPC_OK_.indexOf(fn) < 0) return { ok: false, error: '허용되지 않은 기능: ' + fn };
  try {
    if (fn === 'getBoard') return { ok: true, data: boardCached_() };
    let out;
    if (RPC_LOCK_.indexOf(fn) >= 0) { // 칸반 저장은 한 번에 하나씩 (동시 저장으로 덮어쓰기 방지)
      const lock = LockService.getScriptLock(); lock.waitLock(25000);
      try { out = globalThis[fn].apply(null, Array.isArray(args) ? args : []); } finally { bumpBoard_(); publishBoard_(); lock.releaseLock(); }
    } else out = globalThis[fn].apply(null, Array.isArray(args) ? args : []);
    try { CacheService.getScriptCache().remove('board'); } catch (e) {} // 바뀐 게 있으니 저장해 둔 칸반 버림
    return { ok: true, data: out === undefined ? null : out };
  }
  catch (e) { return { ok: false, error: String(e.message || e) }; }
}
const RPC_LOCK_ = ['updateStatus', 'addTask', 'updateTask', 'hideTask', 'restoreTask', 'addEvent', 'updateEvent', 'addProject', 'updateProject', 'deleteProject', 'markMail', 'mailToTask', 'addMemo', 'updateMemo', 'deleteMemo', 'deleteEvent'];
/** 시트에 뭔가 쓰면 칸반 저장본 버전을 바꿈 → 예전 칸반을 다시 돌려주지 않음 (tbl_ put/append/remove에서도 호출) */
function bumpBoard_() {
  try { const c = CacheService.getScriptCache(); c.remove('board'); c.put('bv', String(Date.now()) + Math.random(), 21600); } catch (e) {}
}
/* ── 실시간: 칸반을 Firestore 문서 boards/main 에 올림 → 앱이 즉시 받음 (syncTasks 끝에서도 호출) ── */
function publishBoard_() {
  try {
    const b = JSON.parse(JSON.stringify(getBoard()));
    const url = 'https://firestore.googleapis.com/v1/projects/' + FCM_PROJECT + '/databases/(default)/documents/boards/main';
    const r = UrlFetchApp.fetch(url, { method: 'patch', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'x-goog-user-project': FCM_PROJECT },
      payload: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(b) }, at: { integerValue: String(Date.now()) } } }) });
    if (r.getResponseCode() !== 200) console.warn('실시간 올리기 실패 ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
    try { const c = CacheService.getScriptCache(); c.put('board', JSON.stringify({ v: c.get('bv') || '0', b: b }), 180); } catch (e) {}
    return r.getResponseCode();
  } catch (e) { console.warn('실시간 올리기 오류 ' + e); return 0; }
}
function testPublish() { Logger.log(publishBoard_()); }

/** 칸반 데이터를 3분간 서버에 저장 (버전이 같을 때만 사용, 읽는 도중 바뀌면 저장 안 함) */
function boardCached_() {
  const c = CacheService.getScriptCache();
  const v0 = c.get('bv') || '0';
  const hit = c.get('board');
  if (hit) { try { const o = JSON.parse(hit); if (o && o.v === v0) return o.b; } catch (e) {} }
  const b = JSON.parse(JSON.stringify(getBoard()));
  if ((c.get('bv') || '0') === v0) { try { c.put('board', JSON.stringify({ v: v0, b: b }), 180); } catch (e) {} }
  return b;
}
function doPost(e) {
  const json = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  let b = {};
  try { b = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { return json({ ok: false, error: 'json' }); }
  if (b.login) return json(googleLogin_(b.login)); // 구글 로그인 → 앱 열쇠
  if (!keyOk_(b.k)) return json({ ok: false, error: 'key' });
  return json(rpcSafe_(b.fn, b.args));
}

function keyOk_(k) { const key = prop_('APP_KEY'); return !!key && k === key; }


/* ── 앱 입구: 허용된 구글 계정만 (Firebase 로그인 토큰을 구글에 확인) ── */
const LOGIN_OK_ = ['by.parang@gmail.com', 'boltnnut@boltnnut.com'];
const FB_WEB_KEY_ = 'AIzaSyD34Z7lyAvZhb5J5lo9nfeV2YwpMyGRLOo'; // Firebase 웹 공개 키 (앱 화면에도 들어있는 값)
function googleLogin_(idToken) {
  try {
    const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FB_WEB_KEY_, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: String(idToken) }) });
    if (r.getResponseCode() !== 200) return { ok: false, error: '로그인 확인 실패 · 다시 시도해주세요' };
    const u = (JSON.parse(r.getContentText()).users || [])[0] || {};
    const em = String(u.email || '').toLowerCase();
    if (!u.emailVerified || LOGIN_OK_.indexOf(em) < 0) return { ok: false, error: '허용되지 않은 계정이에요 (' + em + ')' };
    return { ok: true, key: prop_('APP_KEY'), email: em };
  } catch (e) { return { ok: false, error: '로그인 확인 오류' }; }
}

/* 새 앱(Firebase) 1단계: 칸반 데이터를 Firestore gs/main/items 로 복사 — 라이브 Code.gs에 있음(편집기에서 실행) */
