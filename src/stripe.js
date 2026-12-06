// Stripe との受け口と送り口。SDK は使わず fetch で呼ぶ（Workers で動かすため・依存を増やさない）。

const STRIPE_API = 'https://api.stripe.com/v1';
const SIGNATURE_TOLERANCE_SEC = 300; // Stripe の既定と同じ5分。古い通知の再生を断る

function hexToBytes(hex) {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Stripe-Signature: t=時刻,v1=署名[,v1=…]。署名は「時刻.本文」を webhook の秘密で HMAC-SHA256 したもの。
// crypto.subtle.verify で比べるので比較時間から署名が漏れない
export async function verifyStripeSignature(secret, payload, header, nowSec = Math.floor(Date.now() / 1000)) {
  if (!secret || !header) return false;
  let t = null;
  const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^\d+$/.test(t) || !sigs.length) return false;
  if (Math.abs(nowSec - Number(t)) > SIGNATURE_TOLERANCE_SEC) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const data = new TextEncoder().encode(`${t}.${payload}`);
  for (const s of sigs) {
    const bytes = hexToBytes(s);
    if (bytes && (await crypto.subtle.verify('HMAC', key, bytes, data))) return true;
  }
  return false;
}

// Guard live Stripe keys (sk_live_...) behind STRIPE_LIVE=true.
export function stripeKey(env) {
  const k = env.STRIPE_SECRET_KEY || '';
  if (/^(sk|rk)_test_/.test(k)) return k;
  if (/^(sk|rk)_live_/.test(k) && env.STRIPE_LIVE === 'true') return k;
  return null;
}

// {a: {b: 1}, c: [{d: 2}]} → a[b]=1&c[0][d]=2（Stripe の form 形式）
function formEncode(obj, prefix, out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

// idempotencyKey: 同じ鍵の2回目は Stripe が1回目の結果を返す（運営がボタンを2度押しても、顧客や契約を二重に作らない）
export async function stripeApi(key, method, path, params, { idempotencyKey } = {}) {
  const init = { method, headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) };
  if (idempotencyKey) init.headers['Idempotency-Key'] = idempotencyKey;
  if (params) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = formEncode(params).toString();
  }
  const res = await fetch(`${STRIPE_API}${path}`, init);
  const body = await res.json().catch(() => ({}));
  // 文にはパスの「?」より前だけを入れる
  if (!res.ok) throw new Error(`Stripe ${method} ${path.split('?')[0]} → ${res.status} ${body?.error?.type ?? ''} ${body?.error?.code ?? ''}`);
  return body;
}
