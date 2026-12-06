// 決済ページの入口。
// 流れ: 有料プランの説明ページのボタン → GET /pay/start?plan=plan1 → LINEログイン → GET /pay/callback（LINEのIDを確かめる）
//       → Stripe Checkout（LINEのIDを契約の metadata に付ける）→ GET /pay/done（決済を確かめて、その段の友だち追加リンクを出す）
// 登録そのものは Stripe の通知（POST /stripe/webhook・index.js）で入る。/pay/done は通知の遅れを埋めるだけ。

import { PAID_PLANS, activeStripeMembership, stripeCustomerOf, registerFromCheckout } from './members.js';
import { stripeApi, stripeKey } from './stripe.js';

const LINE_AUTHORIZE = 'https://access.line.me/oauth2/v2.1/authorize';
const LINE_TOKEN = 'https://api.line.me/oauth2/v2.1/token';
const LINE_VERIFY = 'https://api.line.me/oauth2/v2.1/verify';
// __Host- の Cookie は Path=/・Secure・Domain なしでしか置けないので、同じ workers.dev の別の Worker から差し込まれない
const LOGIN_COOKIE = '__Host-bot_pay';
const DONE_COOKIE = '__Host-bot_done';
// Partner会員用の入口。外部販売チャネル の掲載にだけ置く申し込みリンク /pay/start?plan=plan1&k=<合言葉> から来た人を、
// LINE ログインの間この Cookie で覚えておき、決済の画面を Partner会員の価格で開く。合言葉は設定 LINK_ENTRY_TOKEN（秘密・32文字以上）
const OFFER_COOKIE = '__Host-bot_offer';
const CHECKOUT_TTL_SEC = 30 * 60; // Checkout の画面の有効時間（Stripe の最短）。持ち運び・放置の二重契約を減らす
// Stripe の契約のうち、まだ終わっていないもの（これがある人には新しい契約を作らない）
const ENDED = ['canceled', 'incomplete_expired'];

// 画面に出す段の名前は設定（PLAN1_LABEL 等）。値段は未決なのでコードに書かない
export const planLabel = (env, plan) => (typeof env[`${plan.toUpperCase()}_LABEL`] === 'string' && env[`${plan.toUpperCase()}_LABEL`].trim()) || '有料プラン';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);
export const addFriendUrl = (env, plan) => httpsUrl(env[`${plan.toUpperCase()}_ADD_FRIEND_URL`]);
const randomHex = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function page(title, bodyHtml, status = 200, headers = {}) {
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:2rem auto;padding:0 16px;line-height:1.7;color:#222;background:#fff}
a.btn{display:inline-block;padding:.8rem 1.4rem;background:#06c755;color:#fff;border-radius:8px;text-decoration:none;font-weight:bold}</style>
</head><body><h1 style="font-size:1.3rem">${esc(title)}</h1>${bodyHtml}</body></html>`;
  const h = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" });
  for (const [k, v] of Object.entries(headers)) for (const one of [].concat(v)) h.append(k, one);
  return new Response(html, { status, headers: h });
}

// 1つの段に価格IDを複数書ける（カンマ区切り）。新しく作る決済は先頭の価格で作り、通知の照合には全部を使う
const priceList = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter((s) => /^price_[A-Za-z0-9]+$/.test(s)) : []);
const pricesFor = (env, plan) => priceList(env[`STRIPE_PRICE_${plan.toUpperCase()}`]);

// Partner会員の価格（設定 STRIPE_LINK_PRICE）。その段の STRIPE_PRICE_PLANn に並んでいて、先頭（一般の申し込み用）でないときだけ使う
// （通知の照合は段の並びで行うので、紐付け・解約・段の移動は一般と同じになる）
function linkPriceFor(env, plan) {
  const p = priceList(env.STRIPE_LINK_PRICE)[0];
  const list = pricesFor(env, plan);
  return p && list.indexOf(p) > 0 ? p : null;
}

// URL と Cookie にそのまま入る文字だけ
const linkToken = (env) => (typeof env.LINK_ENTRY_TOKEN === 'string' && /^[A-Za-z0-9_-]{32,200}$/.test(env.LINK_ENTRY_TOKEN) ? env.LINK_ENTRY_TOKEN : null);

// 合言葉の照合。ハッシュどうしを比べ、長さや一致した文字数で時間が変わらないようにする
async function sameSecret(given, secret) {
  if (typeof given !== 'string' || !given || !secret || given.length > 200) return false;
  const h = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([h(given), h(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function priceToPlan(env) {
  const m = {};
  for (const plan of PAID_PLANS) for (const p of pricesFor(env, plan)) m[p] = plan;
  return m;
}

// 0円の価格。設定 STRIPE_ZERO_PRICE。
// 段をまたいで1つ。段は契約の metadata.plan で持つ。新しく作る契約は先頭の価格で作る。
// 決済ページでは使わない。登録に効くのは、管理画面から作った印（metadata.granted_by）のある契約だけ（members.js applySubscription）
export const zeroPrices = (env) => priceList(env.STRIPE_ZERO_PRICE);

const isLive = (key) => /^(sk|rk)_live_/.test(key || '');

function baseUrl(env) {
  const b = httpsUrl(env.PUBLIC_BASE_URL);
  return b ? b.replace(/\/+$/, '') : null;
}

const loginChannelId = (env) => (/^\d{5,20}$/.test(String(env.LINE_LOGIN_CHANNEL_ID ?? '')) ? String(env.LINE_LOGIN_CHANNEL_ID) : null);

function cookieValue(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

function addFriendHtml(env, plan) {
  const u = addFriendUrl(env, plan);
  return u
    ? `<p>下のボタンから、${esc(planLabel(env, plan))}専用の公式LINEを友だちに追加してください。このページは他の人に教えないでください。</p><p><a class="btn" href="${esc(u)}">公式LINEを友だちに追加</a></p>`
    : '<p>専用の公式LINEの案内を準備中です。運営からご連絡します。</p>';
}

function portalHtml(env) {
  const u = httpsUrl(env.STRIPE_PORTAL_LOGIN_URL);
  return u ? `<p>プランの変更・解約・お支払い方法の変更は<a href="${esc(u)}">こちら（Stripe のお客さまページ）</a>から行えます。</p>` : '';
}

const notReady = () => page('準備中です', '<p>お申し込みの受付を準備中です。</p>', 503);

// GET /pay/start?plan=plan1[&k=合言葉] … LINEログインへ送る。state と ID トークンの nonce を、この閲覧器だけに置く Cookie と結びつける
// （別の人の LINE ログインの結果を差し込まれて、他人のLINEのIDで払わされないように）。k は Partner会員用の入口の合言葉
export async function payStart(request, env) {
  const url = new URL(request.url);
  const plan = url.searchParams.get('plan');
  const base = baseUrl(env);
  const clientId = loginChannelId(env);
  if (!base || !clientId || !stripeKey(env)) return notReady();
  if (!PAID_PLANS.includes(plan) || !pricesFor(env, plan).length) return page('プランが見つかりません', '<p>説明ページからやり直してください。</p>', 404);
  const k = url.searchParams.get('k');
  // 合言葉が違う・その段に Partner会員の価格が無いときは、一般の値段に黙って切り替えずに止める（崩れたリンクで一般の値段を払わせない）
  const offer = k !== null;
  if (offer && !(linkPriceFor(env, plan) && (await sameSecret(k, linkToken(env))))) {
    return page('リンクが正しくありません', '<p>外部販売チャネル に載っている申し込みリンクを、もう一度開いてください。</p>', 404);
  }
  const nonce = randomHex();
  const auth = new URL(LINE_AUTHORIZE);
  auth.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: `${base}/pay/callback`,
    state: `${plan}.${nonce}`, scope: 'openid', nonce,
  }).toString();
  // 一般の入口から来たときは、前に Partner用のリンクを開いた印を消す（一般の申し込みが Partnerの値段にならないように）
  return new Response(null, { status: 302, headers: [
    ['Location', auth.toString()], ['Cache-Control', 'no-store'], ['Set-Cookie', cookie(LOGIN_COOKIE, nonce, 900)],
    ['Set-Cookie', offer ? cookie(OFFER_COOKIE, k, 900) : cookie(OFFER_COOKIE, '', 0)],
  ] });
}

const clearLogin = { 'Set-Cookie': [cookie(LOGIN_COOKIE, '', 0), cookie(OFFER_COOKIE, '', 0)] };

// LINEログインの結果から LINEのID（sub）を取り出す。ID トークンは LINE の確認の口で確かめる（署名・期限・宛先・nonce）
async function lineUserIdFromCode(env, base, clientId, code, nonce) {
  const tokenRes = await fetch(LINE_TOKEN, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: `${base}/pay/callback`,
      client_id: clientId, client_secret: env.LINE_LOGIN_CHANNEL_SECRET }).toString(),
  });
  if (!tokenRes.ok) throw new Error(`LINE token ${tokenRes.status}`);
  const { id_token: idToken } = await tokenRes.json();
  if (!idToken) throw new Error('LINE token: no id_token');
  const verifyRes = await fetch(LINE_VERIFY, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ id_token: idToken, client_id: clientId, nonce }).toString(),
  });
  if (!verifyRes.ok) throw new Error(`LINE verify ${verifyRes.status}`);
  const claims = await verifyRes.json();
  if (claims.aud !== clientId || claims.nonce !== nonce || !/^U[0-9a-f]{32}$/.test(claims.sub || '')) {
    throw new Error('LINE verify: claims mismatch');
  }
  return claims.sub;
}

// GET /pay/callback?code=…&state=plan1.nonce
export async function payCallback(request, env, db, log = console.log) {
  const url = new URL(request.url);
  const base = baseUrl(env);
  const key = stripeKey(env);
  const clientId = loginChannelId(env);
  if (!base || !key || !clientId || !env.LINE_LOGIN_CHANNEL_SECRET) return notReady();
  const nonce = cookieValue(request, LOGIN_COOKIE);
  const state = url.searchParams.get('state') || '';
  const dot = state.indexOf('.');
  const plan = state.slice(0, dot);
  const code = url.searchParams.get('code');
  const retry = () => page('もう一度お試しください', '<p>LINEでのログインを確認できませんでした。説明ページからもう一度お申し込みください。</p>', 400, clearLogin);
  // LINEログインを断った（error=access_denied）・時間切れ・別の閲覧器で開いた、など
  if (!nonce || dot < 0 || state.slice(dot + 1) !== nonce || !PAID_PLANS.includes(plan) || !pricesFor(env, plan).length || !code) return retry();
  // Partner用の入口から来た印があるのに今の合言葉と合わない（手続きの途中で合言葉を替えた等）ときは、一般の値段に黙って切り替えずに止める
  const offer = cookieValue(request, OFFER_COOKIE);
  const linkPrice = linkPriceFor(env, plan);
  const useLink = !!offer && !!linkPrice && (await sameSecret(offer, linkToken(env)));
  if (offer && !useLink) {
    return page('リンクが正しくありません', '<p>外部販売チャネル に載っている申し込みリンクを、もう一度開いてください。</p>', 400, clearLogin);
  }

  let userId;
  try {
    userId = await lineUserIdFromCode(env, base, clientId, code, nonce);
  } catch (e) {
    log(`[MembershipBot] LINEログインの確認に失敗: ${e?.message ?? e}`);
    return retry();
  }

  // すでに契約がある人には新しい契約を作らない（二重の請求を防ぐ。段の変更は Stripe のお客さまページで今の契約を替える）。
  // D1 の写しに加え、顧客が分かっていれば Stripe 側の今の契約も見る
  const already = (p, unpaid = false) => page('すでにお申し込み済みです',
    p ? `<p>${esc(planLabel(env, p))}にご登録があります。</p>${addFriendHtml(env, p)}${portalHtml(env)}`
      : unpaid ? `<p>お支払いが確認できていないご契約があります。お客さまページでお支払い方法を更新してください。</p>${portalHtml(env)}`
        : `<p>お手続き中のご契約があります。少し時間をおいて、もう一度このページを開いてください。</p>${portalHtml(env)}`, 200, clearLogin);
  const current = await activeStripeMembership(db, userId);
  if (current) return already(current.plan);
  const customer = await stripeCustomerOf(db, userId);
  let session;
  try {
    if (customer) {
      const subs = await stripeApi(key, 'GET', `/subscriptions?customer=${encodeURIComponent(customer)}&status=all&limit=20`);
      const open = (subs?.data || []).filter((s) => !ENDED.includes(s.status));
      if (open.length) return already(null, open.some((s) => s.status === 'unpaid' || s.status === 'past_due'));
    }
    const doneToken = randomHex();
    // Partner会員用の入口から来た人（印の Cookie が今の合言葉と同じ）だけ Partner会員の価格。ほかは段の先頭の価格
    const price = useLink ? linkPrice : pricesFor(env, plan)[0];
    session = await stripeApi(key, 'POST', '/checkout/sessions', {
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      success_url: `${base}/pay/done?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: httpsUrl(env.PLANS_URL) || `${base}/pay/canceled`,
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SEC,
      client_reference_id: userId,
      customer: customer || undefined, // 2回目からは同じ顧客（LINEのIDごとに Stripe の顧客を1つに寄せる）
      // done_token: 申し込みを始めた閲覧器と、決済後に完了画面を開いた閲覧器が同じかを確かめる
      metadata: { line_user_id: userId, plan, done_token: doneToken },
      // 契約の通知（customer.subscription.*）にも LINEのIDが乗るように、契約の側にも付ける
      subscription_data: { metadata: { line_user_id: userId, plan } },
    });
    if (!httpsUrl(session?.url)) throw new Error('Stripe: no checkout url');
    return new Response(null, { status: 303, headers: [
      ['Location', session.url], ['Cache-Control', 'no-store'],
      ...clearLogin['Set-Cookie'].map((c) => ['Set-Cookie', c]), ['Set-Cookie', cookie(DONE_COOKIE, doneToken, CHECKOUT_TTL_SEC + 600)],
    ] });
  } catch (e) {
    log(`[MembershipBot] Stripe の決済ページを作れなかった: ${e?.message ?? e}`);
    return page('いまお申し込みを受け付けられません', '<p>少し時間をおいて、もう一度お試しください。</p>', 502, clearLogin);
  }
}

// GET /pay/done?session_id=cs_… … 決済が済んだことを Stripe に確かめて登録し、申し込みを始めた閲覧器にだけ、その段の友だち追加リンクを出す
export async function payDone(request, env, db, log = console.log) {
  const id = new URL(request.url).searchParams.get('session_id') || '';
  const key = stripeKey(env);
  if (!key) return notReady();
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return page('確認できませんでした', '<p>決済を確認できませんでした。</p>', 400);
  let session;
  try {
    session = await stripeApi(key, 'GET', `/checkout/sessions/${id}?expand[]=subscription`);
  } catch (e) {
    log(`[MembershipBot] 決済の確認に失敗: ${e?.message ?? e}`);
    return page('確認できませんでした', '<p>決済を確認できませんでした。少し時間をおいて、このページを開き直してください。</p>', 502);
  }
  const reg = session?.livemode === isLive(key) ? await registerFromCheckout(db, session, priceToPlan(env), { live: isLive(key), log }) : null;
  if (!reg) return page('確認できませんでした', '<p>決済が完了していないか、確認できませんでした。お支払いが済んでいる場合は、運営へご連絡ください。</p>', 400);
  const token = cookieValue(request, DONE_COOKIE);
  const sameBrowser = !!token && typeof session.metadata?.done_token === 'string' && token === session.metadata.done_token;
  if (!sameBrowser) {
    // 決済の画面の URL が持ち運ばれた・別の閲覧器で開いた。登録はしたが、リンクは出さない
    log(`[BotAlert] 完了画面を、申し込みを始めた閲覧器と違う閲覧器で開いた（契約 ${session.subscription?.id}）。持ち運ばれた決済の画面でないか確かめる`);
    return page('お申し込みありがとうございます', `<p>ご登録が済みました。専用の公式LINEのご案内は、LINEでログインした端末から説明ページの「申し込む」をもう一度開くと表示されます（新しい請求にはなりません）。</p>${portalHtml(env)}`);
  }
  // Cookie は消さない（開き直しても同じ画面が出るように。40分で切れる）
  return page('お申し込みありがとうございます', `${addFriendHtml(env, reg.plan)}${portalHtml(env)}`);
}

export function payCanceled() {
  return page('お申し込みを取りやめました', '<p>お支払いは行われていません。</p>');
}
