// 회사 기밀 보호: 차단 단어가 들어간 글은 AI로 보내지 않는다.
// 차단 단어는 Firestore config/guard.blockWords (배열)에서 읽고, 없으면 기본값 사용.

const DEFAULT_BLOCK = ['대외비', '기밀', '비밀번호', '계좌', '주민등록', '계약서', '단가표'];

function isBlocked(text, blockWords) {
  const words = (blockWords && blockWords.length ? blockWords : DEFAULT_BLOCK)
    .map((w) => String(w).trim())
    .filter(Boolean);
  const t = String(text || '');
  const hit = words.find((w) => t.includes(w));
  return hit ? { blocked: true, word: hit } : { blocked: false };
}

module.exports = { isBlocked, DEFAULT_BLOCK };
