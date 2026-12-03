/**
 * 클로쫄병 — boltnnut@boltnnut.com 계정에서 도는 회사 메일 비서
 *  2) 10분마다 새 메일 확인 → 확인해야 할 메일을 잔디 「클로대장님」에 알림 (원래 안 읽음이면 안 읽음 유지)
 *  3) 잔디 /쫄병 명령 → 해당 메일에 답장 초안 (임시보관함에만, 절대 발송 안 함)
 *  4) 잔디 알림 메일(멘션·1:1 요청) → 갓생 칸반에 할 일 자동 등록
 *
 * 스크립트 속성 (직접 입력):
 *  JANDI_WEBHOOK  잔디 수신 웹훅 주소 (클로대장님 토픽)
 *  JANDI_TOKEN    잔디 발신 웹훅(/쫄병) 토큰
 *  GEMINI_API_KEY Gemini API 키
 *  GODSAENG_URL   갓생 Apps Script 웹앱 주소 (…/exec)
 *  GODSAENG_KEY   갓생 연결 코드 (APP_KEY)
 */

const TZ = 'Asia/Seoul';
const CHECK_FROM = 8, CHECK_TO = 20;          // 메일 확인 시간대 (시)
const DEFAULT_PROJECT = '볼트앤너트';          // 프로젝트 판단 불가 시
const SECRET_RE = /견적|단가|원가|마진|계약|발주서|세금계산서|계산서|기밀|대외비|비밀유지|NDA|급여|연봉|정산|통장|계좌|비밀번호|패스워드|password|인증번호|OTP|주민등록|신분증|여권|입찰|투찰|confidential|quotation|invoice|contract|price ?list/i;
const SKIP_FROM_RE = /no-?reply|noreply|newsletter|mailer-daemon|notifications?@|news@|marketing|promo|info@.*(coupang|naver|kakao)|@(facebookmail|linkedin|google)\.com/i;

const prop_ = k => PropertiesService.getScriptProperties().getProperty(k);
const setProp_ = (k, v) => PropertiesService.getScriptProperties().setProperty(k, v);
const fmt_ = (d, f) => Utilities.formatDate(d, TZ, f);

/* ───────── 보안: 민감 메일은 AI로 안 보내고, 나머지도 번호·금액·연락처를 가림 ───────── */
function isSecret_(text) {
  const extra = String(prop_('MAIL_BLOCK_WORDS') || '').split(',').map(s => s.trim()).filter(Boolean);
  const s = String(text || '');
  return SECRET_RE.test(s) || extra.some(w => s.toLowerCase().indexOf(w.toLowerCase()) >= 0);
}
function mask_(text) {
  return String(text || '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[이메일]')
    .replace(/\b\d{6}-?[1-4]\d{6}\b/g, '[주민번호]')
    .replace(/\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/g, '[카드번호]')
    .replace(/\b\d{3}-\d{2}-\d{5}\b/g, '[사업자번호]')
    .replace(/(\+82[- ]?|\b0)\d{1,2}[- .)]?\d{3,4}[- .]?\d{4}\b/g, '[전화]')
    .replace(/\b\d{2,6}-\d{2,6}-\d{2,8}(-\d{1,3})?\b/g, '[번호]')
    .replace(/(₩|\$|USD|KRW|EUR|JPY|CNY)\s?[\d,.]+|[\d][\d,.]*\s?(원|만\s?원|억|천만|백만|달러|불|엔|위안|USD|KRW)/g, '[금액]')
    .replace(/\d{8,}/g, '[번호]');
}
const plain_ = s => String(s || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').replace(/^>.*$/gm, '').trim();

/* ───────── Gemini (JSON) ───────── */
function gemini_(prompt) {
  const models = ['gemini-flash-lite-latest', 'gemini-flash-latest'];
  let last = '';
  for (let mi = 0; mi < models.length; mi++) {
    for (let a = 0; a < 2; a++) {
      const r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + models[mi] + ':generateContent', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { 'x-goog-api-key': prop_('GEMINI_API_KEY') },
        payload: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.3 } }),
      });
      const code = r.getResponseCode();
      let d = {}; try { d = JSON.parse(r.getContentText()); } catch (e) {}
      if (code === 200) {
        const txt = ((((d.candidates || [])[0] || {}).content || {}).parts || []).map(p => p.text || '').join('');
        try { return JSON.parse(txt.replace(/^```(json)?\s*|\s*```$/g, '')); } catch (e) { last = 'JSON 형식 오류'; continue; }
      }
      last = (d.error && d.error.message) || String(code);
      if (code === 400 || code === 403) break;
      Utilities.sleep(a ? 6000 : 2500);
    }
  }
  throw new Error('Gemini 실패: ' + last);
}

/* ───────── 잔디로 보내기 ───────── */
function jandi_(body, info, color) {
  const url = prop_('JANDI_WEBHOOK');
  if (!url) { console.warn('JANDI_WEBHOOK 없음'); return 0; }
  const r = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Accept: 'application/vnd.tosslab.jandi-v2+json' },
    payload: JSON.stringify({ body: body, connectColor: color || '#3B5BDB', connectInfo: info || [] }) });
  if (r.getResponseCode() >= 300) console.warn('잔디 실패 ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
  return r.getResponseCode();
}
const mailLink_ = id => 'https://mail.google.com/mail/u/?authuser=' + Session.getActiveUser().getEmail() + '#all/' + id;

/* ───────── 이미 처리한 메일 기록 ───────── */
function seen_() { try { return JSON.parse(prop_('CLO_SEEN') || '[]'); } catch (e) { return []; } }
function markSeen_(ids) { const s = seen_().concat(ids); setProp_('CLO_SEEN', JSON.stringify(s.slice(-400))); }

/* ═════════ 2) + 4) 10분마다: 새 메일 확인 ═════════ */
function checkMail() {
  const now = new Date(), h = Number(fmt_(now, 'H'));
  if (h < CHECK_FROM || h >= CHECK_TO) return '시간 외';
  const lock = LockService.getScriptLock(); if (!lock.tryLock(5000)) return '실행 중';
  try {
    const lastSec = Number(prop_('CLO_LAST') || Math.floor((now.getTime() - 14 * 3600 * 1000) / 1000)); // 처음엔 지난 14시간
    const seen = new Set(seen_());
    const threads = GmailApp.search('in:inbox after:' + lastSec, 0, 40);
    const newIds = [], important = [];
    threads.forEach(th => {
      th.getMessages().forEach(msg => {
        const id = msg.getId();
        if (seen.has(id) || msg.getDate().getTime() / 1000 < lastSec - 60) return;
        newIds.push(id);
        const wasUnread = msg.isUnread();
        try {
          const from = msg.getFrom();
          if (/boltnnut@boltnnut\.com/i.test(from)) { /* 내가 보낸 메일은 건너뜀 */ }
          else if (/jandi/i.test(from)) handleJandiMail_(msg);                 // 4) 잔디 알림 메일
          else if (!SKIP_FROM_RE.test(from)) { const r = judgeMail_(msg); if (r) important.push(r); } // 2)
        } catch (e) { console.warn('메일 처리 실패 ' + id + ' ' + e); }
        if (wasUnread && !msg.isUnread()) msg.markUnread();                // 원래 안 읽음이면 그대로
      });
    });
    important.forEach(r => jandi_('📬 확인할 메일: ' + r.subject, [
      { title: '보낸 사람', description: r.from },
      { title: '요약', description: r.summary },
      { title: '왜 확인해야 하나요', description: r.why },
      { title: '바로가기', description: r.link },
    ], '#E8590C'));
    markSeen_(newIds);
    setProp_('CLO_LAST', String(Math.floor(now.getTime() / 1000)));
    return '새 메일 ' + newIds.length + ' · 알림 ' + important.length;
  } finally { lock.releaseLock(); }
}

/** 확인해야 할 메일인지 판단. 맞으면 알림 내용 반환 */
function judgeMail_(msg) {
  const from = msg.getFrom(), subject = msg.getSubject() || '(제목 없음)';
  const body = plain_(msg.getPlainBody()).slice(0, 3000);
  if (/unsubscribe|수신\s*거부|광고\)|\(광고/i.test(body.slice(-800) + subject)) return null;
  const base = { from: from.replace(/<[^>]+>/, '').trim() || from, subject: subject, link: mailLink_(msg.getThread().getId()) };
  if (isSecret_(subject + '\n' + body)) {
    return Object.assign(base, { summary: '🔒 견적·계약 등 보안 메일이라 AI 요약을 하지 않았어요. 원문에서 확인해 주세요.', why: '견적·발주·계약 관련 메일' });
  }
  if (!prop_('GEMINI_API_KEY')) return null;
  const r = gemini_('너는 1인 기업 대표의 메일 비서다. 아래 메일이 대표가 직접 확인해야 하는 메일인지 판단하라.\n' +
    '확인 필요: 고객·거래처 문의, 견적·발주·계약 관련, 기한이 있는 요청, 대표를 직접 지목한 메일.\n' +
    '불필요: 광고, 뉴스레터, 자동 알림, 결제·배송 자동 메일, 스팸.\n' +
    'JSON만: {"need":true/false,"summary":"한국어 2줄 요약","why":"확인해야 하는 이유 한 줄"}\n\n' +
    '보낸 사람: ' + mask_(from) + '\n제목: ' + mask_(subject) + '\n본문:\n' + mask_(body));
  if (!r || !r.need) return null;
  return Object.assign(base, { summary: String(r.summary || '').slice(0, 300), why: String(r.why || '').slice(0, 120) });
}

/* ═════════ 4) 잔디 알림 메일 → 갓생 할 일 ═════════ */
function handleJandiMail_(msg) {
  const body = plain_(msg.getPlainBody()).slice(0, 2500), subject = msg.getSubject() || '';
  if (!prop_('GEMINI_API_KEY')) return;
  const projects = godsaengProjects_();
  const today = fmt_(new Date(), 'yyyy-MM-dd (E)');
  const secret = isSecret_(subject + '\n' + body);
  const r = gemini_('오늘은 ' + today + '. 아래는 업무 메신저 잔디의 알림 메일이다. 다른 사람이 나에게 일을 요청한 것인지 판단하고 할 일로 정리하라.\n' +
    '규칙: 마감 표현(내일, 금요일까지, 12/10 등)이 있으면 YYYY-MM-DD로 변환, 없으면 빈칸. ' +
    '프로젝트는 목록에서 가장 알맞은 것 이름 그대로, 판단 불가면 빈칸.\n' +
    '프로젝트 목록: ' + projects.map(p => p.name).join(', ') + '\n' +
    'JSON만: {"isRequest":true/false,"requester":"요청한 사람","room":"토픽/대화방 이름","title":"할 일 한 줄 요약(30자 이내)","due":"YYYY-MM-DD 또는 빈칸","project":"프로젝트 이름 또는 빈칸","request":"원문 요청 요약"}\n\n' +
    '제목: ' + mask_(subject) + '\n본문:\n' + (secret ? mask_(body).replace(SECRET_RE, '[보안]') : mask_(body)));
  if (!r || !r.isRequest || !r.title) return;
  const todayYmd = fmt_(new Date(), 'yyyy-MM-dd');
  const due = /^\d{4}-\d{2}-\d{2}$/.test(r.due || '') ? r.due : todayYmd;
  let proj = projects.find(p => p.name === r.project) || projects.find(p => p.name === DEFAULT_PROJECT) ||
    projects.find(p => /볼트|bolt/i.test(p.name));
  const title = (r.requester ? r.requester + '님 요청 — ' : '') + r.title;
  const memo = '잔디 · ' + (r.room || '') + (r.requester ? ' · ' + r.requester : '') + '\n' + (r.request || '');
  godsaengCall_('addTask', [{ title: title.slice(0, 120), due: due, project: proj ? proj.id : '', memo: memo.slice(0, 500) }]);
  jandi_('📝 할 일 등록했어요: ' + title, [
    { title: '마감', description: due + (r.due ? '' : ' (마감 언급 없어 오늘로)') },
    { title: '프로젝트', description: proj ? proj.name : '(없음)' },
    { title: '원문', description: (r.request || '').slice(0, 200) },
    { title: '고치기', description: '갓생 앱에서 수정: https://parang-sumin.github.io/godsaeng/' },
  ], '#2F9E44');
}

/* ───────── 갓생 앱 API ───────── */
function godsaengCall_(fn, args) {
  const r = UrlFetchApp.fetch(prop_('GODSAENG_URL'), { method: 'post', contentType: 'text/plain', muteHttpExceptions: true, followRedirects: true,
    payload: JSON.stringify({ k: prop_('GODSAENG_KEY'), fn: fn, args: args || [] }) });
  let j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) { throw new Error('갓생 응답 오류 ' + r.getResponseCode()); }
  if (!j.ok) throw new Error('갓생 오류: ' + j.error);
  return j.data;
}
function godsaengProjects_() {
  const c = CacheService.getScriptCache(), hit = c.get('projects');
  if (hit) return JSON.parse(hit);
  const url = prop_('GODSAENG_URL') + '?' + ['api=rpc', 'fn=getBoard', 'a=%5B%5D', 'k=' + encodeURIComponent(prop_('GODSAENG_KEY'))].join('&');
  const j = JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true }).getContentText());
  const list = ((j.data && j.data.projects) || []).map(p => ({ id: p.id, name: p.name }));
  c.put('projects', JSON.stringify(list), 600);
  return list;
}

/* ═════════ 3) 잔디 /쫄병 → 답장 초안 ═════════ */
function doPost(e) {
  const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  let b = {}; try { b = JSON.parse(e.postData.contents || '{}'); } catch (err) { return out({ body: '형식 오류' }); }
  const toks = String(prop_('JANDI_TOKEN') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (toks.indexOf(String(b.token)) < 0) return out({ body: '클로쫄병 연결 확인 실패 (토큰)' });
  const text = String(b.data || '').trim();
  let msg;
  try { msg = draftReply_(text); } catch (err) { msg = '⚠️ 실패: ' + (err.message || err); }
  jandi_('🫡 ' + msg.split('\n')[0], msg.split('\n').length > 1 ? [{ title: '내용', description: msg.split('\n').slice(1).join('\n').slice(0, 1500) }] : []);
  return out({ body: msg.split('\n')[0] });
}

function draftReply_(text) {
  if (!text) return '어떤 메일에 어떻게 답장할지 적어주세요.\n예) /쫄병 김대리 견적 문의 메일에 다음 주 화요일까지 회신드린다고 답장 써놔';
  if (!prop_('GEMINI_API_KEY')) throw new Error('GEMINI_API_KEY 없음');
  // 최근 메일 후보
  const threads = GmailApp.search('in:inbox newer_than:21d -from:me', 0, 25);
  const pick = /^(\d+)\s*번/.exec(text); // "2번에 …" = 지난번 후보 목록에서 고르기
  let th = null, instruction = text;
  if (pick) {
    const last = JSON.parse(CacheService.getScriptCache().get('cands') || '[]');
    const id = last[Number(pick[1]) - 1];
    if (id) { th = GmailApp.getThreadById(id); instruction = text.replace(pick[0], '').replace(/^\s*(에|메일에)\s*/, ''); }
  }
  if (!th) {
    const list = threads.map((t, i) => { const m = t.getMessages().pop(); return i + '. ' + fmt_(m.getDate(), 'M/d') + ' | ' + mask_(m.getFrom().replace(/<[^>]+>/, '')) + ' | ' + mask_(t.getFirstMessageSubject()); });
    const r = gemini_('아래 요청이 가리키는 메일을 목록에서 골라라. 확실하면 한 개, 애매하면 후보 최대 3개.\n' +
      'JSON만: {"match":[번호들],"sure":true/false,"instruction":"답장에 담을 내용만 정리"}\n\n요청: ' + mask_(text) + '\n\n목록:\n' + list.join('\n'));
    const m = (r && Array.isArray(r.match) ? r.match : []).filter(i => threads[i]);
    if (!m.length) return '어떤 메일인지 못 찾았어요. 보낸 사람이나 제목을 조금 더 알려주세요.';
    if (!r.sure || m.length > 1) {
      CacheService.getScriptCache().put('cands', JSON.stringify(m.map(i => threads[i].getId())), 1800);
      return '어떤 메일인지 골라주세요 (예: /쫄병 2번에 ' + (r.instruction || '…') + ')\n' +
        m.map((i, k) => (k + 1) + '번) ' + threads[i].getMessages().pop().getFrom().replace(/<[^>]+>/, '').trim() + ' — ' + threads[i].getFirstMessageSubject()).join('\n');
    }
    th = threads[m[0]]; instruction = r.instruction || text;
  }
  const msg = th.getMessages().filter(x => !/boltnnut@boltnnut\.com/i.test(x.getFrom())).pop() || th.getMessages().pop();
  const orig = plain_(msg.getPlainBody()).slice(0, 3000);
  if (isSecret_(th.getFirstMessageSubject() + '\n' + orig) || isSecret_(instruction)) {
    return '🔒 견적·계약 등 보안 메일이라 AI로 보내지 않았어요. 이 답장은 직접 써주세요: ' + th.getFirstMessageSubject() + '\n' + mailLink_(th.getId());
  }
  const r = gemini_('너는 볼트앤너트 대표의 메일 비서다. 원본 메일에 대한 정중하고 간결한 한국어 업무 답장 본문을 써라. ' +
    '대표가 지시한 내용만 담고, 모르는 사실은 지어내지 마라. [금액]·[전화] 같은 가림 표시는 그대로 둬라. 서명은 넣지 마라.\n' +
    'JSON만: {"body":"답장 본문"}\n\n[대표 지시]\n' + mask_(instruction) + '\n\n[원본 메일]\n보낸 사람: ' + mask_(msg.getFrom()) + '\n제목: ' + mask_(th.getFirstMessageSubject()) + '\n본문:\n' + mask_(orig));
  const body = String((r && r.body) || '').trim();
  if (!body) throw new Error('답장 내용을 만들지 못했어요');
  const wasUnread = msg.isUnread();
  msg.createDraftReply(body); // 임시보관함에만 저장 (발송 안 함)
  if (wasUnread && !msg.isUnread()) msg.markUnread();
  return '답장 초안을 임시보관함에 저장했어요: ' + th.getFirstMessageSubject() + '\n' + body.slice(0, 600) + '\n\n임시보관함: https://mail.google.com/mail/u/?authuser=' + Session.getActiveUser().getEmail() + '#drafts';
}

/* ───────── 설치·시험 ───────── */
function installClo() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'checkMail').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkMail').timeBased().everyMinutes(10).create();
  return checkMail();
}
function testClo() {
  Logger.log('잔디: ' + jandi_('🫡 클로쫄병 메일 비서 연결 완료!', [{ title: '할 수 있는 일', description: '· 10분마다(8~20시) 확인할 메일 알림\n· /쫄병 ○○ 메일에 ○○○라고 답장 써놔 → 임시보관함에 초안\n· 잔디 요청 알림 메일 → 갓생 할 일 등록' }]));
  Logger.log('갓생 프로젝트: ' + godsaengProjects_().map(p => p.name).join(', '));
}
