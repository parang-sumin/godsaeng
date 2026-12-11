// 권한 신호등 — 1단계 규칙 (노란불 위주)
// green: 자동 실행 / yellow: 초안 → 승인 대기 / red: 비서는 절대 실행 안 함(사장님만)

const LIGHTS = {
  // 초록: 읽기·분류·정리
  read_mail: 'green',
  classify: 'green',
  summarize: 'green',
  notify: 'green',
  send_brief: 'green',
  add_task: 'green', // 잔디 요청 → 할 일 등록 (기존 클로쫄병과 동일)

  // 노랑: 초안까지만, 승인 후 실행
  draft_reply: 'yellow',
  change_due: 'yellow',
  complete_task: 'yellow',
  archive_task: 'yellow',
  add_event: 'yellow',
  reprioritize: 'yellow',

  // 빨강: 비서 실행 금지
  send_mail: 'red',
  delete: 'red',
  share_external: 'red',
  touch_secret: 'red',
};

function lightOf(action) {
  // 모르는 행동은 안전하게 빨강으로 취급
  return LIGHTS[action] || 'red';
}

module.exports = { LIGHTS, lightOf };
