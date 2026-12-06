// LINE Messaging API の受け口と送り口。署名検証は line-group-bot と同じ方式。

const LINE_API = 'https://api.line.me/v2/bot';

// channel secretでHMAC-SHA256。crypto.subtle.verifyで比べるので比較時間から署名が漏れない
export async function verifySignature(channelSecret, bodyText, signature) {
  if (!signature || !channelSecret) return false;
  let sig;
  try { sig = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0)); } catch (_) { return false; }
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(channelSecret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(bodyText));
}

async function post(token, path, body) {
  try {
    const res = await fetch(`${LINE_API}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { ok: res.ok, status: res.status, body: await res.text() };
  } catch (e) {
    return { ok: false, status: 0, body: String(e) };
  }
}

// 返信（Reply API）は通数に数えない。返信トークンは受信から1分以内に1回だけ使える。
export function lineReply(token, replyToken, messages) {
  return post(token, '/message/reply', { replyToken, messages });
}

// プッシュは通数に数える。返信が間に合わなかったときだけ使う。
export function linePush(token, to, messages) {
  return post(token, '/message/push', { to, messages });
}

// 「入力中…」の表示（loading animation）。通数に数えない。5〜60秒（5秒刻み）。こちらから返事が届くと消える。1対1のトークだけ
export function lineLoading(token, chatId, seconds = 60) {
  return post(token, '/chat/loading/start', { chatId, loadingSeconds: seconds });
}

export function text(t, quickReply) {
  const m = { type: 'text', text: t };
  if (quickReply) m.quickReply = quickReply;
  return m;
}

export const CONSENT_BUTTONS = {
  items: [
    { type: 'action', action: { type: 'postback', label: '同意して質問する', data: 'consent=yes', displayText: '同意して質問する' } },
    { type: 'action', action: { type: 'postback', label: '同意しない', data: 'consent=no', displayText: '同意しない' } },
  ],
};
