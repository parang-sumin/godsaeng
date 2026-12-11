// 쫄병 본부(PM 비서의 뇌) — Firebase Functions (서울 리전)
// 감각(구글 스크립트) → POST /event → 판단·초안·검수 → 기록(Firestore) → 보고(잔디) → 승인 대기
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const { handleMail } = require('./lib/brain');

admin.initializeApp();
const db = admin.firestore();

const AI_GATEWAY_KEY = defineSecret('AI_GATEWAY_KEY');
const JJOL_KEY = defineSecret('JJOL_KEY');           // 구글 스크립트·앱이 쓰는 출입증
const JANDI_WEBHOOK = defineSecret('JANDI_WEBHOOK'); // 클로대장님 토픽 수신 웹훅

const nowIso = () => new Date().toISOString();

async function readConfig() {
  const [guard, models] = await Promise.all([db.doc('config/guard').get(), db.doc('config/models').get()]);
  return {
    blockWords: (guard.exists && guard.data().blockWords) || [],
    models: (models.exists && models.data()) || {},
  };
}

async function nextNo() {
  const ref = db.doc('config/counter');
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const no = ((snap.exists && snap.data().approvalNo) || 0) + 1;
    tx.set(ref, { approvalNo: no }, { merge: true });
    return no;
  });
}

async function postJandi(url, text) {
  if (!url || !text) return;
  await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/vnd.tosslab.jandi-v2+json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: text }),
  });
}

async function onEvent(req, res) {
  const { type, mail, ctx = {}, shadow = false } = req.body || {}; // shadow: 병행 운영 기간 — 판단·기록만, 잔디 발송 안 함
  if (type !== 'mail' || !mail) return res.status(400).json({ error: 'type=mail 과 mail 필요' });

  const dup = await db.collection('events').doc(`mail_${mail.id}`).get();
  if (dup.exists) return res.json({ skipped: 'already handled' });

  const cfg = await readConfig();
  const out = await handleMail(mail, { ...ctx, ...cfg }, { apiKey: AI_GATEWAY_KEY.value(), now: nowIso, fetch });

  const nos = [];
  for (const a of out.approvals) {
    const no = await nextNo();
    nos.push(no);
    await db.collection('approvals').doc(String(no)).set({ no, ...a, status: 'pending', createdAt: nowIso() });
  }
  await db.collection('events').doc(`mail_${mail.id}`).set({ type, mailId: mail.id, subject: mail.subject, notify: out.notify, at: nowIso() });
  await db.collection('logs').add({ ...out.log, shadow, message: out.message || '' });

  if (out.notify && out.message && !shadow) {
    const tail = nos.length ? `\n승인 대기: ${nos.map((n) => `#${n}`).join(', ')}  (/쫄병 승인 번호 · /쫄병 거절 번호)` : '';
    await postJandi(JANDI_WEBHOOK.value(), out.message + tail);
  }
  return res.json({ notify: out.notify, approvals: nos });
}

async function onApprove(req, res) {
  const { no, decision } = req.body || {};
  const ref = db.collection('approvals').doc(String(no));
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ error: `#${no} 없음` });
  if (snap.data().status !== 'pending') return res.json({ already: snap.data().status });
  const status = decision === 'ok' ? 'approved' : 'rejected';
  await ref.update({ status, decidedAt: nowIso() });
  return res.json({ no, status });
}

// 구글 스크립트(손)가 가져가서 실행할 '승인된 일' 목록
async function onActions(req, res) {
  const snap = await db.collection('approvals').where('status', '==', 'approved').limit(20).get();
  return res.json({ actions: snap.docs.map((d) => d.data()) });
}

async function onDone(req, res) {
  const { no, ok, result } = req.body || {};
  await db.collection('approvals').doc(String(no)).update({ status: ok ? 'done' : 'failed', result: result || '', doneAt: nowIso() });
  return res.json({ no, ok: !!ok });
}

async function onPending(req, res) {
  const snap = await db.collection('approvals').where('status', '==', 'pending').limit(50).get();
  return res.json({ pending: snap.docs.map((d) => d.data()).sort((a, b) => a.no - b.no) });
}

const ROUTES = {
  'POST /event': onEvent,
  'POST /approve': onApprove,
  'GET /actions': onActions,
  'POST /done': onDone,
  'GET /pending': onPending,
};

exports.jjol = onRequest(
  { region: 'asia-northeast3', secrets: [AI_GATEWAY_KEY, JJOL_KEY, JANDI_WEBHOOK], timeoutSeconds: 120, cors: ['https://parang-sumin.github.io'] },
  async (req, res) => {
    if (req.get('x-jjol-key') !== JJOL_KEY.value()) return res.status(401).json({ error: '출입증 없음' });
    const path = (req.path || '/').replace(/\/+$/, '') || '/';
    const fn = ROUTES[`${req.method} ${path}`];
    if (!fn) return res.status(404).json({ error: `${req.method} ${path} 없음` });
    try {
      return await fn(req, res);
    } catch (e) {
      await db.collection('logs').add({ at: nowIso(), type: 'error', path, error: String(e).slice(0, 1000) });
      return res.status(500).json({ error: String(e).slice(0, 300) });
    }
  }
);
