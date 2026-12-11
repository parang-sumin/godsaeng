const test = require('node:test');
const assert = require('node:assert');
const { handleMail, shouldNotify, numbersNotInSource } = require('../lib/brain');
const { lightOf } = require('../lib/rules');

const ctx = { projects: ['위텍 견적', '바로발주 리뉴얼'], tasks: ['수출바우처 보고서 제출'] };
const mail = { id: 'm1', from: 'kim@acme.com', fromName: '김대리', to: 'boltnnut@boltnnut.com', cc: '', subject: '바로발주 견적 문의', date: '2026-12-11', body: '안녕하세요. 부품 300개 견적 부탁드립니다. 12월 20일까지 회신 부탁드려요.' };

function fakeFetch(replies) {
  const calls = [];
  const fn = async (url, opt) => {
    const body = JSON.parse(opt.body);
    calls.push(body.model);
    const content = JSON.stringify(replies[body.model]);
    return { ok: true, json: async () => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) };
  };
  fn.calls = calls;
  return fn;
}

test('신호등: 모르는 행동은 빨강', () => {
  assert.equal(lightOf('send_mail'), 'red');
  assert.equal(lightOf('???'), 'red');
  assert.equal(lightOf('draft_reply'), 'yellow');
  assert.equal(lightOf('summarize'), 'green');
});

test('알림 규칙: 이름 또는 할 일 단어', () => {
  assert.equal(shouldNotify({ ...mail, subject: '점심', body: '메뉴' }, ctx).notify, false);
  assert.equal(shouldNotify({ ...mail, subject: '점심', body: '한수민 매니저님 확인' }, ctx).notify, true);
  assert.equal(shouldNotify(mail, ctx).notify, true);
});

test('숫자 대조', () => {
  assert.deepEqual(numbersNotInSource('300개, 12월 20일, 단가 5,000원', mail.body), ['5,000']);
});

test('답장 필요 메일: 요약→초안→검수→승인 대기 2건', async () => {
  const f = fakeFetch({
    'anthropic/claude-haiku-5.5': { summary: '부품 300개 견적 요청, 12/20까지 회신', needsReply: true, replyPoint: '견적 일정 안내', taskTitle: '바로발주 견적 회신', due: '2026-12-20' },
    'anthropic/claude-sonnet-5.5': { subject: 'Re: 바로발주 견적 문의', body: '300개 견적은 [확인 필요] 단가로 5,000원입니다.' },
    'google/gemini-3.1-flash-lite': { ok: false, problems: ['단가 5,000원은 원문에 없음'] },
  });
  const out = await handleMail(mail, ctx, { apiKey: 'k', now: () => 't', fetch: f });
  assert.equal(out.notify, true);
  assert.deepEqual(f.calls, ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5', 'google/gemini-3.1-flash-lite']);
  assert.equal(out.approvals.length, 2);
  const draft = out.approvals.find((a) => a.action === 'draft_reply');
  assert.equal(draft.light, 'yellow');
  assert.equal(draft.check.ok, false);
  assert.ok(draft.check.problems.length >= 2); // 모델 지적 + 규칙 지적
  assert.match(out.message, /검수 지적/);
});

test('보안 단어 메일은 AI 호출 없음', async () => {
  const f = fakeFetch({});
  const out = await handleMail({ ...mail, body: mail.body + ' 대외비 자료 첨부' }, ctx, { apiKey: 'k', now: () => 't', fetch: f });
  assert.equal(out.notify, true);
  assert.equal(f.calls.length, 0);
  assert.match(out.message, /요약 생략/);
});

test('알림 대상 아니면 AI 호출 없음 (비용 0)', async () => {
  const f = fakeFetch({});
  const out = await handleMail({ ...mail, subject: '뉴스레터', body: '이번 주 소식' }, ctx, { apiKey: 'k', now: () => 't', fetch: f });
  assert.equal(out.notify, false);
  assert.equal(f.calls.length, 0);
});
