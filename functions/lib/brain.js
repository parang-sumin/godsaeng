// 쫄병(PM 비서)의 판단 로직 — Firebase와 분리해 테스트하기 쉽게 만든 순수 로직
const { lightOf } = require('./rules');
const { isBlocked } = require('./guard');
const { chatJSON, DEFAULT_MODELS } = require('./ai');

const OWNER_NAME = '한수민';

// ① 알릴지 말지는 AI가 아니라 '규칙'으로 결정 (할루시네이션 방지)
function shouldNotify(mail, ctx) {
  const hay = [mail.to, mail.cc, mail.subject, mail.body].join(' ');
  if (hay.includes(OWNER_NAME)) return { notify: true, reason: `'${OWNER_NAME}' 포함` };
  const words = new Set();
  [...(ctx.projects || []), ...(ctx.tasks || [])].forEach((title) => {
    String(title)
      .split(/[\s·,./()[\]-]+/)
      .filter((w) => w.length >= 3)
      .forEach((w) => words.add(w));
  });
  const text = [mail.subject, mail.body].join(' ');
  const hit = [...words].find((w) => text.includes(w));
  if (hit) return { notify: true, reason: `할 일·프로젝트 단어 '${hit}' 겹침` };
  return { notify: false, reason: '알림 기준에 해당 없음' };
}

const SUMMARY_SYSTEM = `너는 1인 사업자 한수민 님의 업무 비서야. 회사 메일 1통을 읽고 JSON으로만 답해.
규칙:
- 메일에 없는 내용은 절대 지어내지 마. 모르면 빈 문자열.
- summary: 한국어 1~2문장 요약
- needsReply: 한수민 님이 답장해야 하면 true
- replyPoint: 답장에서 다룰 핵심(메일에 근거한 것만), 없으면 ""
- taskTitle: 할 일로 등록할 만한 일이 있으면 15자 이내 제목, 없으면 ""
- due: 메일에 날짜가 명시된 경우에만 YYYY-MM-DD, 아니면 ""
형식: {"summary":"","needsReply":false,"replyPoint":"","taskTitle":"","due":""}`;

const DRAFT_SYSTEM = `너는 한수민 님 대신 회사 메일 답장 '초안'을 쓰는 작가야. JSON으로만 답해.
규칙: 원문에 있는 사실·숫자·이름만 사용. 확정 못 하는 내용(가격, 일정 등)은 [확인 필요]로 표시.
정중한 비즈니스 한국어, 5~8문장. 형식: {"subject":"Re: ...","body":"..."}`;

const CHECK_SYSTEM = `너는 검수관이야. 원문 메일과 답장 초안을 비교해서 JSON으로만 답해.
초안에 나온 사람 이름, 회사명, 제품명, 숫자, 날짜가 원문에 실제로 있는지 하나씩 확인해.
원문에 없는데 초안이 단정한 내용이 있으면 problems에 적어. [확인 필요] 표시는 문제 아님.
형식: {"ok":true,"problems":[]}`;

// 숫자·날짜는 규칙으로도 한 번 더 대조 (모델 2개 + 규칙 1개 = 3중 확인)
function numbersNotInSource(draft, source) {
  const nums = String(draft).match(/\d[\d,.:/-]*\d|\d/g) || [];
  const src = String(source);
  return [...new Set(nums)].filter((n) => !src.includes(n));
}

async function handleMail(mail, ctx, deps) {
  const log = { at: deps.now(), type: 'mail', mailId: mail.id, subject: mail.subject, steps: [] };
  const step = (s) => log.steps.push(s);
  const out = { notify: false, message: null, approvals: [], tasks: [], log };

  const n = shouldNotify(mail, ctx);
  step({ who: '규칙', what: 'notify', light: lightOf('notify'), result: n });
  if (!n.notify) return out;
  out.notify = true;

  const guard = isBlocked([mail.subject, mail.body].join('\n'), ctx.blockWords);
  if (guard.blocked) {
    step({ who: '보안 필터', what: 'skip_ai', result: `'${guard.word}' 포함 → AI 생략` });
    out.message = `📩 ${mail.fromName || mail.from}\n「${mail.subject}」\n(보안 단어 포함 — 요약 생략)\n사유: ${n.reason}`;
    return out;
  }

  const models = { ...DEFAULT_MODELS, ...(ctx.models || {}) };
  const source = `보낸 사람: ${mail.from}\n받는 사람: ${mail.to}\n참조: ${mail.cc || ''}\n제목: ${mail.subject}\n날짜: ${mail.date}\n\n${mail.body}`;
  const s = await chatJSON({ apiKey: deps.apiKey, model: models.fast, system: SUMMARY_SYSTEM, user: source, fetchImpl: deps.fetch });
  step({ who: '비서', model: models.fast, what: 'summarize', light: lightOf('summarize'), result: s.json, usage: s.usage });
  const sum = s.json || {};

  out.message = `📩 ${mail.fromName || mail.from}\n「${mail.subject}」\n${sum.summary || '(요약 실패 — 원문 확인)'}\n사유: ${n.reason}`;

  if (sum.taskTitle) {
    // 할 일 등록은 초록불이지만, 메일에서 나온 건 '제안'으로만 (사장님이 앱에서 확인)
    out.approvals.push({ action: 'add_task', light: 'yellow', title: sum.taskTitle, due: sum.due || '', from: `메일: ${mail.subject}` });
  }

  if (sum.needsReply) {
    const d = await chatJSON({ apiKey: deps.apiKey, model: models.writer, system: DRAFT_SYSTEM, user: `${source}\n\n[답장 핵심] ${sum.replyPoint || ''}`, maxTokens: 1200, fetchImpl: deps.fetch });
    step({ who: '작가', model: models.writer, what: 'draft_reply', light: lightOf('draft_reply'), usage: d.usage });
    const draft = d.json || {};

    const c = await chatJSON({ apiKey: deps.apiKey, model: models.checker, system: CHECK_SYSTEM, user: `[원문]\n${source}\n\n[초안]\n${draft.body || ''}`, fetchImpl: deps.fetch });
    const ruleProblems = numbersNotInSource(draft.body, source).map((x) => `숫자 '${x}'가 원문에 없음`);
    const problems = [...((c.json && c.json.problems) || []), ...ruleProblems];
    step({ who: '검수관', model: models.checker, what: 'check', result: { ok: problems.length === 0, problems }, usage: c.usage });

    out.approvals.push({
      action: 'draft_reply',
      light: lightOf('draft_reply'),
      mailId: mail.id,
      threadId: mail.threadId || '',
      to: mail.from,
      subject: draft.subject || `Re: ${mail.subject}`,
      body: draft.body || '',
      check: { ok: problems.length === 0, problems },
    });
    out.message += problems.length
      ? `\n✍️ 답장 초안 있음 — ⚠️ 검수 지적 ${problems.length}건, 확인 필요`
      : '\n✍️ 답장 초안 있음 (검수 통과)';
  }
  return out;
}

module.exports = { handleMail, shouldNotify, numbersNotInSource, OWNER_NAME };
