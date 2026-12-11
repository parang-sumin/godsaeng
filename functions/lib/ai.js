// Vercel AI Gateway (OpenAI 호환 주소) 호출 — 키 하나로 여러 회사 모델 사용
const GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/chat/completions';

// 역할별 모델 배정 (Firestore config/models 로 바꿀 수 있음)
const DEFAULT_MODELS = {
  fast: 'anthropic/claude-haiku-5.5',      // 분류·요약 (비서)
  writer: 'anthropic/claude-sonnet-5.5',   // 답장 초안 (작가)
  checker: 'google/gemini-3.1-flash-lite', // 교차 검수 (다른 회사 모델)
};

async function chatJSON({ apiKey, model, system, user, maxTokens = 800, fetchImpl = fetch }) {
  const res = await fetchImpl(GATEWAY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`AI ${model} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || '{}';
  const usage = data.usage || {};
  return { json: parseJSON(text), usage, model };
}

function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    const m = String(text).match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch (_) { /* fallthrough */ }
    }
    return { _parseError: true, raw: String(text).slice(0, 500) };
  }
}

module.exports = { chatJSON, parseJSON, DEFAULT_MODELS, GATEWAY_URL };
