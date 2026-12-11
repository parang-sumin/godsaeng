/**
 * 쫄병 본부 연결 (클로쫄병 프로젝트에 파일로 추가)
 * - 감각: 새 메일을 본부(Firebase)로 보냄  → jjolSendMail_(msg)
 * - 손:   본부에서 '승인된 일'을 가져와 실행 → jjolRunActions (10분 트리거)
 * - 귀:   잔디 /쫄병 승인 12 · /쫄병 거절 12 → jjolCommand_(text)
 *
 * 스크립트 속성: JJOL_URL (본부 주소), JJOL_KEY (출입증), JJOL_MODE ('shadow' = 병행 운영: 본부는 판단·기록만)
 */

function jjolCall_(method, path, body) {
  const r = UrlFetchApp.fetch(prop_('JJOL_URL') + path, {
    method: method, contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-jjol-key': prop_('JJOL_KEY') },
    payload: body ? JSON.stringify(body) : undefined,
  });
  const code = r.getResponseCode();
  let j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (code >= 300) throw new Error('본부 ' + path + ' ' + code + ' ' + (j.error || ''));
  return j;
}

/** 메일 1통을 본부로 보냄 (checkMail 안에서 호출) */
function jjolSendMail_(msg) {
  if (!prop_('JJOL_URL')) return null;
  const board = godsaengBoardTitles_();
  return jjolCall_('post', '/event', {
    type: 'mail',
    shadow: prop_('JJOL_MODE') === 'shadow',
    mail: {
      id: msg.getId(), threadId: msg.getThread().getId(),
      from: msg.getFrom(), fromName: msg.getFrom().replace(/<[^>]+>/, '').trim(),
      to: msg.getTo(), cc: msg.getCc(), subject: msg.getSubject() || '(제목 없음)',
      date: fmt_(msg.getDate(), 'yyyy-MM-dd HH:mm'),
      body: plain_(msg.getPlainBody()).slice(0, 3000),
    },
    ctx: board,
  });
}

/** 갓생 프로젝트명·진행 중 할 일 제목 (알림 기준용) */
function godsaengBoardTitles_() {
  const c = CacheService.getScriptCache(), hit = c.get('boardTitles');
  if (hit) return JSON.parse(hit);
  const url = prop_('GODSAENG_URL') + '?' + ['api=rpc', 'fn=getBoard', 'a=%5B%5D', 'k=' + encodeURIComponent(prop_('GODSAENG_KEY'))].join('&');
  const j = JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true }).getContentText());
  const d = j.data || {};
  const out = {
    projects: (d.projects || []).map(p => p.name),
    tasks: (d.tasks || []).filter(t => t.status !== 'done').map(t => t.title).slice(0, 200),
  };
  c.put('boardTitles', JSON.stringify(out), 600);
  return out;
}

/** 승인된 일 실행 (10분 트리거) — 메일 '발송'은 절대 안 함, 임시보관함 초안까지만 */
function jjolRunActions() {
  if (!prop_('JJOL_URL')) return '본부 미연결';
  const acts = (jjolCall_('get', '/actions').actions || []);
  acts.forEach(a => {
    try {
      if (a.action === 'draft_reply') {
        const msg = GmailApp.getMessageById(a.mailId);
        msg.createDraftReply(a.body);
        jjolCall_('post', '/done', { no: a.no, ok: true, result: '임시보관함에 초안 저장' });
        jandi_('📝 #' + a.no + ' 답장 초안을 임시보관함에 넣었어요 (발송은 직접)', [{ title: '제목', description: a.subject }]);
      } else if (a.action === 'add_task') {
        godsaengCall_('addTask', [{ title: a.title, due: a.due || fmt_(new Date(), 'yyyy-MM-dd'), project: '', memo: a.from || '' }]);
        jjolCall_('post', '/done', { no: a.no, ok: true, result: '할 일 등록' });
      } else {
        jjolCall_('post', '/done', { no: a.no, ok: false, result: '모르는 행동 — 실행 안 함' });
      }
    } catch (e) {
      jjolCall_('post', '/done', { no: a.no, ok: false, result: String(e).slice(0, 300) });
    }
  });
  return '실행 ' + acts.length + '건';
}

/** 잔디 명령: '승인 12' / '거절 12' / '대기' — 처리했으면 답 문자열, 아니면 null */
function jjolCommand_(text) {
  if (!prop_('JJOL_URL')) return null;
  const m = String(text).match(/^(승인|거절)\s*#?(\d+)/);
  if (m) {
    const r = jjolCall_('post', '/approve', { no: Number(m[2]), decision: m[1] === '승인' ? 'ok' : 'no' });
    if (r.already) return '#' + m[2] + '은 이미 처리됐어요 (' + r.already + ')';
    return m[1] === '승인' ? '✅ #' + m[2] + ' 승인 — 10분 안에 실행할게요' : '🗑️ #' + m[2] + ' 거절했어요';
  }
  if (/^대기/.test(text)) {
    const p = jjolCall_('get', '/pending').pending || [];
    if (!p.length) return '승인 대기 없음';
    return '승인 대기 ' + p.length + '건\n' + p.map(a => '#' + a.no + ' ' + (a.action === 'draft_reply' ? '답장 초안: ' + a.subject + (a.check && !a.check.ok ? ' ⚠️' : '') : '할 일: ' + a.title)).join('\n');
  }
  return null;
}

function installJjol() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'jjolRunActions').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('jjolRunActions').timeBased().everyMinutes(10).create();
  return '설치 완료';
}

function testJjol() {
  const t = GmailApp.search('in:inbox newer_than:3d', 0, 1)[0];
  if (!t) return '최근 메일 없음';
  return JSON.stringify(jjolSendMail_(t.getMessages().pop()));
}
