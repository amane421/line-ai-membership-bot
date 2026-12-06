// 有料の段の登録の試験。D1 は node:sqlite、LINE・Stripe は fetch の差し替えで模擬し、外部へは送らない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { handleEvent } from '../src/bot.js';
import { handleStripeEvent, applySubscription, isMember, claimCodeFor, registerManual, endManual, listMembers, activePlansOf, grantViaStripe, MemberError } from '../src/members.js';
import { verifyStripeSignature, stripeKey } from '../src/stripe.js';
import { payStart, payCallback, payDone, priceToPlan, zeroPrices } from '../src/pay.js';
import * as T from '../src/texts.js';

function d1() {
  const sq = new DatabaseSync(':memory:');
  sq.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return {
    sq,
    prepare(sql) {
      let args = [];
      const st = {
        bind(...a) { args = a; return st; },
        async run() { const r = sq.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
        async first() { return sq.prepare(sql).get(...args) ?? null; },
        async all() { return { results: sq.prepare(sql).all(...args) }; },
      };
      return st;
    },
  };
}

const U1 = `U${'a'.repeat(32)}`;
const U2 = `U${'b'.repeat(32)}`;
const U3 = `U${'c'.repeat(32)}`;
const ENV = {
  PUBLIC_BASE_URL: 'https://line-ai-membership-bot.example.workers.dev',
  LINE_LOGIN_CHANNEL_ID: '1234567890',
  LINE_LOGIN_CHANNEL_SECRET: 'login-secret',
  STRIPE_SECRET_KEY: 'sk_test_dummy',
  STRIPE_PRICE_PLAN1: 'price_plan1, price_plan1old',
  STRIPE_PRICE_PLAN2: 'price_plan2',
  STRIPE_PRICE_PLAN3: 'price_plan3',
  PLAN1_ADD_FRIEND_URL: 'https://lin.ee/plan1',
  PLAN2_ADD_FRIEND_URL: 'https://lin.ee/plan2',
  PLAN2_LABEL: 'Proのプラン',
  STRIPE_PORTAL_LOGIN_URL: 'https://billing.stripe.com/p/login/test_x',
  PLANS_URL: 'https://example.com/plans',
};
const P2P = priceToPlan(ENV);
const quiet = () => {};

// Stripe の契約（取り直したときの中身）
const subObj = ({ id = 'sub_1', user = U1, price = 'price_plan1', status = 'active', livemode = false, items } = {}) => ({
  id, object: 'subscription', customer: 'cus_1', status, livemode, metadata: { line_user_id: user, plan: 'plan1' },
  items: { data: items ?? [{ price: { id: price } }] },
});
// Stripe の通知。中身は使わず、取り直した契約（stripe[id]）で反映する
const subEvent = (type, sub, livemode = false) => ({ id: `evt_${Math.random()}`, type, created: 1000, livemode, data: { object: sub } });
const checkoutEvent = (subId = 'sub_1', livemode = false) => ({ id: 'evt_c', type: 'checkout.session.completed', created: 1000, livemode,
  data: { object: { mode: 'subscription', payment_status: 'paid', subscription: subId, customer: 'cus_1', metadata: { line_user_id: U1, plan: 'plan1' } } } });
function stripeState(initial = {}) {
  const subs = { ...initial };
  return { subs, opts: (extra = {}) => ({ priceToPlan: P2P, fetchSubscription: async (id) => subs[id], log: quiet, ...extra }) };
}

// ---- Stripe の署名・鍵 ----

const sign = (secret, payload, t) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}`;

test('Stripe の署名: 正しい署名は通り、違う秘密・古い時刻・壊れた形は通らない', async () => {
  const now = 1_800_000_000;
  const body = '{"id":"evt_1"}';
  assert.equal(await verifyStripeSignature('whsec_a', body, sign('whsec_a', body, now), now), true);
  assert.equal(await verifyStripeSignature('whsec_a', body, `${sign('whsec_b', body, now)},v1=00`, now), false);
  assert.equal(await verifyStripeSignature('whsec_a', body, sign('whsec_a', body, now - 301), now), false);
  assert.equal(await verifyStripeSignature('whsec_a', `${body} `, sign('whsec_a', body, now), now), false);
  assert.equal(await verifyStripeSignature('whsec_a', body, 'garbage', now), false);
  assert.equal(await verifyStripeSignature('whsec_a', body, null, now), false);
  assert.equal(await verifyStripeSignature('whsec_a', body, `t=${now},v1=${'0'.repeat(64)},${sign('whsec_a', body, now).split(',')[1]}`, now), true);
});

test('本番の鍵は STRIPE_LIVE=true が無いと使わない', () => {
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: 'sk_test_x' }), 'sk_test_x');
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: 'sk_live_x' }), null);
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_LIVE: 'true' }), 'sk_live_x');
  assert.equal(stripeKey({}), null);
});

test('1つの段に価格IDを複数書ける（旧価格の契約も段に結びつく）', () => {
  assert.deepEqual(P2P, { price_plan1: 'plan1', price_plan1old: 'plan1', price_plan2: 'plan2', price_plan3: 'plan3' });
});

// ---- Stripe の通知で登録・移す・外す（中身は Stripe から取り直す） ----

test('決済完了で登録され、その段の公式LINEだけで答える', async () => {
  const db = d1();
  const s = stripeState({ sub_1: subObj() });
  assert.equal(await handleStripeEvent(db, checkoutEvent(), s.opts()), 'active plan1');
  assert.equal(await isMember(db, U1, 'plan1'), true);
  assert.equal(await isMember(db, U1, 'plan2'), false);
  assert.equal(await isMember(db, U2, 'plan1'), false);
});

test('同じ秒の通知がどんな順で届いても、Stripe の今の状態になる', async () => {
  const db = d1();
  const s = stripeState({ sub_1: subObj({ status: 'active' }) });
  // 通知の中身は「incomplete」でも、取り直した今の状態（active）で反映する
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  await handleStripeEvent(db, subEvent('customer.subscription.updated', subObj({ status: 'active' })), s.opts());
  await handleStripeEvent(db, subEvent('customer.subscription.created', subObj({ status: 'incomplete' })), s.opts());
  assert.equal(await isMember(db, U1, 'plan1'), true);
  // 解約後に古い通知が届いても、今の状態（canceled）のまま
  s.subs.sub_1 = subObj({ status: 'canceled' });
  await handleStripeEvent(db, subEvent('customer.subscription.deleted', subObj({ status: 'canceled' })), s.opts());
  await handleStripeEvent(db, subEvent('customer.subscription.updated', subObj({ status: 'active' })), s.opts());
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  assert.equal(await isMember(db, U1, 'plan1'), false);
});

test('終わった契約は、同時に走った古い取り直し（active）が後から書き込まれても戻らない', async () => {
  const db = d1();
  await applySubscription(db, subObj({ status: 'active' }), P2P, { log: quiet });
  await applySubscription(db, subObj({ status: 'canceled' }), P2P, { log: quiet });
  await applySubscription(db, subObj({ status: 'active' }), P2P, { log: quiet });
  assert.equal(await isMember(db, U1, 'plan1'), false);
  assert.equal(db.sq.prepare('SELECT status FROM memberships').get().status, 'canceled');
});

test('取り直しに失敗したら例外のまま返す（Stripe に再送させる）', async () => {
  const db = d1();
  await assert.rejects(handleStripeEvent(db, checkoutEvent(), { priceToPlan: P2P, fetchSubscription: async () => { throw new Error('Stripe 500'); }, log: quiet }));
});

test('ほかの用途の契約・LINEのIDの無い契約・形の違う契約IDは問い合わせない', async () => {
  const db = d1();
  let fetched = 0;
  const opts = { priceToPlan: P2P, fetchSubscription: async () => { fetched++; return subObj(); }, log: quiet };
  assert.match(await handleStripeEvent(db, { ...subEvent('customer.subscription.updated', { id: 'sub_x', metadata: {} }) }, opts), /^skip/);
  assert.match(await handleStripeEvent(db, { ...checkoutEvent(), data: { object: { mode: 'payment' } } }, opts), /^skip/);
  assert.match(await handleStripeEvent(db, checkoutEvent('sub_../x'), opts), /^skip/);
  assert.match(await handleStripeEvent(db, { id: 'e', type: 'invoice.paid', livemode: false, data: { object: {} } }, opts), /^skip/);
  assert.equal(fetched, 0);
});

test('試験の鍵では本番の通知・契約を反映せず、本番の鍵では試験の契約を反映しない', async () => {
  const db = d1();
  const s = stripeState({ sub_1: subObj({ livemode: true }) });
  assert.match(await handleStripeEvent(db, checkoutEvent('sub_1', true), s.opts()), /^skip: livemode/);
  assert.match(await handleStripeEvent(db, checkoutEvent('sub_1', false), s.opts()), /^skip: livemode/);
  assert.match(await handleStripeEvent(db, checkoutEvent('sub_1', true), s.opts({ live: true })), /^active/);
  s.subs.sub_2 = subObj({ id: 'sub_2', user: U2 });
  assert.match(await handleStripeEvent(db, checkoutEvent('sub_2', true), s.opts({ live: true })), /^skip: livemode/);
  assert.equal(await isMember(db, U2, 'plan1'), false);
});

test('段を替えると移り、元の段では答えなくなる。解約の予約中は使え、解約で外れる', async () => {
  const db = d1();
  const s = stripeState({ sub_1: subObj() });
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  s.subs.sub_1 = subObj({ price: 'price_plan2' });
  await handleStripeEvent(db, subEvent('customer.subscription.updated', s.subs.sub_1), s.opts());
  assert.equal(await isMember(db, U1, 'plan1'), false);
  assert.equal(await isMember(db, U1, 'plan2'), true);
  s.subs.sub_1 = { ...subObj({ price: 'price_plan2' }), cancel_at_period_end: true }; // 解約の予約中は status=active のまま
  await handleStripeEvent(db, subEvent('customer.subscription.updated', s.subs.sub_1), s.opts());
  assert.equal(await isMember(db, U1, 'plan2'), true);
  s.subs.sub_1 = subObj({ price: 'price_plan2', status: 'canceled' });
  await handleStripeEvent(db, subEvent('customer.subscription.deleted', s.subs.sub_1), s.opts());
  assert.equal(await isMember(db, U1, 'plan2'), false);
});

test('引き落としの再試行中（past_due）は使え、未払い（unpaid）・試用期間（trialing）では使えない', async () => {
  const db = d1();
  const s = stripeState({ sub_1: subObj({ status: 'past_due' }) });
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  assert.equal(await isMember(db, U1, 'plan1'), true);
  s.subs.sub_1 = subObj({ status: 'unpaid' });
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  assert.equal(await isMember(db, U1, 'plan1'), false);
  s.subs.sub_1 = subObj({ status: 'trialing' });
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  assert.equal(await isMember(db, U1, 'plan1'), false);
});

test('価格が設定に無い契約: 登録の無い契約は入れず、登録済みなら使えない状態にして知らせる', async () => {
  const db = d1();
  const logs = [];
  const s = stripeState({ sub_1: subObj({ price: 'price_other' }) });
  assert.equal(await handleStripeEvent(db, checkoutEvent(), s.opts({ log: (m) => logs.push(m) })), 'skip: unknown price');
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM memberships').get().c, 0);
  // 旧価格（設定にカンマ区切りで残したもの）は段に結びつく
  s.subs.sub_1 = subObj({ price: 'price_plan1old' });
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  assert.equal(await isMember(db, U1, 'plan1'), true);
  // お客さまページで設定に無い価格へ替えられたら、使えない側に倒す
  s.subs.sub_1 = subObj({ price: 'price_cheap_yearly' });
  assert.equal(await handleStripeEvent(db, subEvent('customer.subscription.updated', s.subs.sub_1), s.opts({ log: (m) => logs.push(m) })), 'unknown_price plan1');
  assert.equal(await isMember(db, U1, 'plan1'), false);
  // 品目が2つの契約も同じ
  s.subs.sub_1 = subObj({ items: [{ price: { id: 'price_plan1' } }, { price: { id: 'price_plan3' } }] });
  await handleStripeEvent(db, subEvent('customer.subscription.updated', s.subs.sub_1), s.opts({ log: (m) => logs.push(m) }));
  assert.equal(await isMember(db, U1, 'plan1'), false);
  assert.ok(logs.every((m) => m.startsWith('[BotAlert]')));
});

test('LINEのIDは後から書き換えられない（最初に登録した人のまま）', async () => {
  const db = d1();
  const s = stripeState({ sub_1: subObj() });
  await handleStripeEvent(db, checkoutEvent(), s.opts());
  s.subs.sub_1 = subObj({ user: U2 });
  await handleStripeEvent(db, subEvent('customer.subscription.updated', s.subs.sub_1), s.opts());
  assert.equal(await isMember(db, U2, 'plan1'), false);
  assert.equal(await isMember(db, U1, 'plan1'), true);
});

test('同じ人に別の契約が有効になったら知らせる。手入力の人が Stripe でも払ったときも', async () => {
  const db = d1();
  const logs = [];
  const s = stripeState({ sub_1: subObj(), sub_2: subObj({ id: 'sub_2', price: 'price_plan2' }) });
  await handleStripeEvent(db, checkoutEvent('sub_1'), s.opts({ log: (m) => logs.push(m) }));
  assert.equal(logs.length, 0);
  await handleStripeEvent(db, checkoutEvent('sub_2'), s.opts({ log: (m) => logs.push(m) }));
  assert.match(logs[0], /\[BotAlert\] 同じ人に有効な登録が複数ある: sub_2（plan2）と sub_1（plan1）/);

  const db2 = d1();
  const logs2 = [];
  await registerManual(db2, { code: await claimCodeFor(db2, U1, 'plan1') });
  await handleStripeEvent(db2, checkoutEvent('sub_1'), s.opts({ log: (m) => logs2.push(m) }));
  assert.match(logs2[0], /手入力（plan1）/);
});

// ---- 有料の公式LINEでの答え方 ----

function botDeps(db, sent, extra = {}) {
  return {
    db,
    config: { account: 'plan1', isPaid: true, requireConsent: false, dailyLimit: 200, freeLineUrl: 'https://lin.ee/free' },
    isMember: (u) => isMember(db, u, 'plan1'),
    claimCode: (u) => claimCodeFor(db, u, 'plan1'),
    movedTo: async (u) => { const p = (await activePlansOf(db, u)).find((x) => x !== 'plan1'); return p ? { label: 'Proのプラン', url: 'https://lin.ee/plan2' } : null; },
    ask: async (m) => { sent.asked.push(m); return { text: '答え' }; },
    reply: async (_t, msgs) => { sent.replies.push(msgs); return { ok: true, status: 200 }; },
    push: async () => ({ ok: true, status: 200 }),
    now: () => 1_800_000_000_000,
    log: quiet,
    ...extra,
  };
}
let n = 0;
const lineMsg = (userId, t = '質問です') => ({ type: 'message', webhookEventId: `w${++n}`, replyToken: 'rt', timestamp: 1_800_000_000_000,
  source: { type: 'user', userId }, message: { type: 'text', text: t } });

test('登録の無い人には答えず、保存もAIへの送信もせず、無料LINEの案内と受付番号を返す', async () => {
  const db = d1();
  const sent = { asked: [], replies: [] };
  const r = await handleEvent(lineMsg(U1), botDeps(db, sent));
  assert.equal(r.kind, 'not_member');
  assert.equal(sent.asked.length, 0);
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM question_log').get().c, 0);
  const t = sent.replies[0][0].text;
  assert.match(t, /有料プランの方専用/);
  assert.match(t, /https:\/\/lin\.ee\/free/);
  const code = t.match(/([A-Z2-9]{4}-[A-Z2-9]{4})/)[1];
  await handleEvent(lineMsg(U1), botDeps(db, sent));
  assert.match(sent.replies[1][0].text, new RegExp(code));
});

test('登録のある人には答える', async () => {
  const db = d1();
  const sent = { asked: [], replies: [] };
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj() }).opts());
  assert.equal((await handleEvent(lineMsg(U1), botDeps(db, sent))).kind, 'answered');
  assert.equal(sent.asked.length, 1);
});

test('段を移った人が元の段のLINEに話しかけると、移った先を案内する', async () => {
  const db = d1();
  const sent = { asked: [], replies: [] };
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj({ price: 'price_plan2' }) }).opts());
  const r = await handleEvent(lineMsg(U1), botDeps(db, sent));
  assert.equal(r.kind, 'moved');
  assert.equal(sent.asked.length, 0);
  assert.match(sent.replies[0][0].text, /Proのプランにご登録があります/);
  assert.match(sent.replies[0][0].text, /lin\.ee\/plan2/);
  assert.doesNotMatch(sent.replies[0][0].text, /受付番号/);
});

test('APIのクレジット切れは混み合いの返事を出し、回数に数えない', async () => {
  const db = d1();
  const sent = { asked: [], replies: [] };
  const logs = [];
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj() }).opts());
  const deps = botDeps(db, sent, {
    ask: async () => { throw Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'), { status: 400 }); },
    log: (m) => logs.push(m),
  });
  const r = await handleEvent(lineMsg(U1), deps);
  assert.equal(r.kind, 'no_credit');
  assert.equal(sent.replies[0][0].text, T.BUSY_REPLY);
  assert.equal(db.sq.prepare('SELECT count FROM daily_usage').get().count, 0);
  assert.equal(db.sq.prepare('SELECT outcome FROM question_log').get().outcome, 'no_credit');
  assert.ok(logs.some((m) => m.startsWith('[BotAlert]')));
});

// ---- 運営の手入力（外部販売チャネル） ----

test('受付番号で登録し、外せる。一覧に LINEのIDの全部は出ない。Stripe の契約は手入力では外せない', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  const r = await registerManual(db, { code: code.toLowerCase().replace('-', ''), note: '外部販売チャネル 10/22' });
  assert.equal(r.plan, 'plan1');
  assert.equal(await isMember(db, U2, 'plan1'), true);
  await registerManual(db, { code, plan: 'plan2' });
  assert.equal(await isMember(db, U2, 'plan1'), false);
  assert.equal(await isMember(db, U2, 'plan2'), true);
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj() }).opts());
  const rows = await listMembers(db);
  assert.equal(rows[0].source, 'manual'); // 手入力が先
  assert.equal(rows[0].person, `…${U2.slice(-6)}`);
  assert.equal(rows[0].note, '外部販売チャネル 10/22');
  assert.doesNotMatch(JSON.stringify(rows), /U[0-9a-f]{32}/);
  await endManual(db, rows[0].key);
  assert.equal(await isMember(db, U2, 'plan2'), false);

  const stripeRow = rows.find((x) => x.source === 'stripe');
  await assert.rejects(endManual(db, stripeRow.key), MemberError);
  await assert.rejects(endManual(db, 'manual:x'), MemberError);
  await assert.rejects(registerManual(db, { code: 'ZZZZ-ZZZZ' }), MemberError);
  await assert.rejects(registerManual(db, { code: '<script>' }), MemberError);
  await assert.rejects(registerManual(db, { code, plan: 'free' }), MemberError);
});

// ---- 決済ページ（LINEログイン → Stripe Checkout → 完了画面） ----

function mockFetch(routes) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [prefix, fn] of routes) {
      if (String(url).startsWith(prefix)) {
        const [status, body] = await fn(String(url), init);
        return new Response(JSON.stringify(body), { status });
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

test('/pay/start: LINEログインへ送り、state と nonce を __Host- の Cookie に結びつける', async () => {
  const res = await payStart(new Request('https://x/pay/start?plan=plan1'), ENV);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://access.line.me/oauth2/v2.1/authorize');
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://line-ai-membership-bot.example.workers.dev/pay/callback');
  const nonce = loc.searchParams.get('nonce');
  assert.equal(loc.searchParams.get('state'), `plan1.${nonce}`);
  const cookies = res.headers.getSetCookie();
  assert.ok(cookies.some((c) => new RegExp(`^__Host-bot_pay=${nonce}; Path=/; HttpOnly; Secure; SameSite=Lax`).test(c)));
  assert.ok(cookies.some((c) => /^__Host-bot_offer=; .*Max-Age=0/.test(c))); // 一般の入口では Partnerの印を消す
  assert.equal((await payStart(new Request('https://x/pay/start?plan=plan9'), ENV)).status, 404);
  assert.equal((await payStart(new Request('https://x/pay/start?plan=plan1'), { ...ENV, STRIPE_SECRET_KEY: 'sk_live_x' })).status, 503);
  assert.equal((await payStart(new Request('https://x/pay/start?plan=plan1'), { ...ENV, PUBLIC_BASE_URL: 'http://x' })).status, 503);
  assert.equal((await payStart(new Request('https://x/pay/start?plan=plan1'), { ...ENV, LINE_LOGIN_CHANNEL_ID: '未作成（…）' })).status, 503);
});

const LOGIN_OK = (nonce, sub = U1) => [
  ['https://api.line.me/oauth2/v2.1/token', () => [200, { id_token: 'idt' }]],
  ['https://api.line.me/oauth2/v2.1/verify', () => [200, { sub, aud: ENV.LINE_LOGIN_CHANNEL_ID, nonce }]],
];
const cb = (state, cookieNonce, code = 'c1') => new Request(`https://x/pay/callback?code=${code}&state=${encodeURIComponent(state)}`,
  { headers: cookieNonce ? { cookie: `other=1; __Host-bot_pay=${cookieNonce}` } : {} });

test('/pay/callback: Cookie と state が合わなければ LINE にも Stripe にも行かない', async () => {
  const db = d1();
  const m = mockFetch([]);
  try {
    assert.equal((await payCallback(cb('plan1.aaa', 'bbb'), ENV, db, quiet)).status, 400);
    assert.equal((await payCallback(cb('plan1.aaa', null), ENV, db, quiet)).status, 400);
    assert.equal((await payCallback(cb('plan9.aaa', 'aaa'), ENV, db, quiet)).status, 400);
    assert.equal(m.calls.length, 0);
  } finally { m.restore(); }
});

test('/pay/callback: LINEの確認で nonce か宛先が違えば決済へ進まない', async () => {
  const db = d1();
  const m = mockFetch([
    ['https://api.line.me/oauth2/v2.1/token', () => [200, { id_token: 'idt' }]],
    ['https://api.line.me/oauth2/v2.1/verify', () => [200, { sub: U1, aud: ENV.LINE_LOGIN_CHANNEL_ID, nonce: 'other' }]],
  ]);
  try {
    assert.equal((await payCallback(cb('plan1.n1', 'n1'), ENV, db, quiet)).status, 400);
    assert.ok(!m.calls.some((c) => c.url.includes('stripe')));
  } finally { m.restore(); }
});

test('/pay/callback: LINEのIDを契約に付け、30分で切れる Stripe Checkout へ送る。完了画面用の合言葉を Cookie に置く', async () => {
  const db = d1();
  let stripeBody;
  const m = mockFetch([...LOGIN_OK('n1'), ['https://api.stripe.com/v1/checkout/sessions', (_u, init) => {
    stripeBody = new URLSearchParams(init.body);
    assert.equal(init.headers.Authorization, 'Bearer sk_test_dummy');
    return [200, { url: 'https://checkout.stripe.com/c/pay/cs_test_1' }];
  }]]);
  try {
    const before = Math.floor(Date.now() / 1000);
    const res = await payCallback(cb('plan1.n1', 'n1'), ENV, db, quiet);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_test_1');
    const cookies = res.headers.getSetCookie();
    assert.ok(cookies.some((c) => /^__Host-bot_pay=; .*Max-Age=0/.test(c)));
    const done = cookies.find((c) => c.startsWith('__Host-bot_done='));
    const token = done.split(';')[0].split('=')[1];
    assert.match(token, /^[0-9a-f]{32}$/);
    assert.equal(stripeBody.get('metadata[done_token]'), token);
    assert.equal(stripeBody.get('mode'), 'subscription');
    assert.equal(stripeBody.get('line_items[0][price]'), 'price_plan1'); // カンマ区切りの先頭
    assert.equal(stripeBody.get('client_reference_id'), U1);
    assert.equal(stripeBody.get('metadata[line_user_id]'), U1);
    assert.equal(stripeBody.get('subscription_data[metadata][line_user_id]'), U1);
    assert.equal(stripeBody.get('subscription_data[metadata][plan]'), 'plan1');
    assert.equal(stripeBody.get('customer'), null); // 初めての人は Stripe が顧客を作る
    const exp = Number(stripeBody.get('expires_at'));
    assert.ok(exp >= before + 1800 && exp <= before + 1805);
    assert.equal(stripeBody.get('success_url'), 'https://line-ai-membership-bot.example.workers.dev/pay/done?session_id={CHECKOUT_SESSION_ID}');
    const tokenCall = m.calls.find((c) => c.url.includes('/token'));
    assert.equal(new URLSearchParams(tokenCall.init.body).get('redirect_uri'), 'https://line-ai-membership-bot.example.workers.dev/pay/callback');
  } finally { m.restore(); }
});

test('/pay/callback: すでに有効な契約がある人には新しい契約を作らず、友だち追加と変更の案内を出す', async () => {
  const db = d1();
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj() }).opts());
  const m = mockFetch(LOGIN_OK('n1'));
  try {
    const res = await payCallback(cb('plan2.n1', 'n1'), ENV, db, quiet);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /lin\.ee\/plan1/);
    assert.match(html, /billing\.stripe\.com/);
    assert.ok(!m.calls.some((c) => c.url.includes('stripe.com/v1')));
  } finally { m.restore(); }
});

test('/pay/callback: 解約済みの人は同じ顧客で作り直す。Stripe 側にまだ終わっていない契約があれば作らない', async () => {
  const db = d1();
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj({ status: 'canceled' }) }).opts());
  let created = 0;
  let body;
  let stripeSubs = [{ id: 'sub_1', status: 'canceled' }];
  const m = mockFetch([...LOGIN_OK('n1'),
    ['https://api.stripe.com/v1/subscriptions?customer=cus_1', () => [200, { data: stripeSubs }]],
    ['https://api.stripe.com/v1/checkout/sessions', (_u, init) => { created++; body = new URLSearchParams(init.body); return [200, { url: 'https://checkout.stripe.com/c/pay/cs_test_2' }]; }]]);
  try {
    assert.equal((await payCallback(cb('plan1.n1', 'n1'), ENV, db, quiet)).status, 303);
    assert.equal(body.get('customer'), 'cus_1');
    // 通知が遅れて D1 にまだ無いが、Stripe にはもう有効な契約がある（別のタブで払った直後など）
    stripeSubs = [{ id: 'sub_1', status: 'canceled' }, { id: 'sub_2', status: 'active' }];
    const res = await payCallback(cb('plan1.n1', 'n1'), ENV, db, quiet);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /お手続き中のご契約があります/);
    assert.equal(created, 1);
  } finally { m.restore(); }
});

const SESSION = (over = {}) => ({ id: 'cs_test_abcdefghij', mode: 'subscription', status: 'complete', payment_status: 'paid', livemode: false,
  subscription: subObj({ id: 'sub_9', user: U2, price: 'price_plan2' }), customer: 'cus_9', metadata: { line_user_id: U2, plan: 'plan2', done_token: 'd'.repeat(32) }, ...over });
const doneReq = (cookieToken) => new Request('https://x/pay/done?session_id=cs_test_abcdefghij',
  { headers: cookieToken ? { cookie: `__Host-bot_done=${cookieToken}` } : {} });

test('/pay/done: 決済が済んでいれば登録し、申し込みを始めた閲覧器にだけ友だち追加リンクを出す', async () => {
  const db = d1();
  let m = mockFetch([['https://api.stripe.com/v1/checkout/sessions/cs_test_abcdefghij?expand[]=subscription', () => [200, SESSION()]]]);
  try {
    const res = await payDone(doneReq('d'.repeat(32)), ENV, db, quiet);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /lin\.ee\/plan2/);
    assert.equal(await isMember(db, U2, 'plan2'), true);
    // Cookie が無い・違う（決済の画面の URL が持ち運ばれた）: 登録はするがリンクは出さない
    const logs = [];
    const res2 = await payDone(doneReq(null), ENV, d1(), (x) => logs.push(x));
    assert.equal(res2.status, 200);
    assert.doesNotMatch(await res2.text(), /lin\.ee/);
    assert.match(logs[0], /\[BotAlert\]/);
    assert.doesNotMatch(await (await payDone(doneReq('e'.repeat(32)), ENV, d1(), quiet)).text(), /lin\.ee/);
  } finally { m.restore(); }
  m = mockFetch([['https://api.stripe.com/v1/checkout/sessions/', () => [200, SESSION({ status: 'open', payment_status: 'unpaid', subscription: null })]]]);
  try {
    const res = await payDone(doneReq('d'.repeat(32)), ENV, d1(), quiet);
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /lin\.ee/);
  } finally { m.restore(); }
  m = mockFetch([]);
  try {
    assert.equal((await payDone(new Request('https://x/pay/done?session_id=../../v1/customers'), ENV, db, quiet)).status, 400);
    assert.equal(m.calls.length, 0);
  } finally { m.restore(); }
});

test('/pay/done: すでに解約済みの契約は、完了画面からも使える状態にしない。本番の決済は試験の鍵では反映しない', async () => {
  const db = d1();
  let m = mockFetch([['https://api.stripe.com/v1/checkout/sessions/', () => [200, SESSION({ subscription: subObj({ id: 'sub_9', user: U2, price: 'price_plan2', status: 'canceled' }) })]]]);
  try {
    assert.equal((await payDone(doneReq('d'.repeat(32)), ENV, db, quiet)).status, 400);
    assert.equal(await isMember(db, U2, 'plan2'), false);
  } finally { m.restore(); }
  m = mockFetch([['https://api.stripe.com/v1/checkout/sessions/', () => [200, SESSION({ livemode: true, subscription: subObj({ id: 'sub_9', user: U2, price: 'price_plan2', livemode: true }) })]]]);
  try {
    assert.equal((await payDone(doneReq('d'.repeat(32)), ENV, db, quiet)).status, 400);
    assert.equal(await isMember(db, U2, 'plan2'), false);
  } finally { m.restore(); }
});

// ---- Partner会員用の入口 ----

const LTOKEN = 'L'.repeat(40);
const LENV = { ...ENV, STRIPE_PRICE_PLAN1: 'price_plan1, price_link1', STRIPE_LINK_PRICE: 'price_link1', LINK_ENTRY_TOKEN: LTOKEN };

test('Partner用の入口: 合言葉が合えば LINE ログインへ送り、印の Cookie を置く。違う・設定が無いときは止める（一般の値段に黙って切り替えない）', async () => {
  const ok = await payStart(new Request(`https://x/pay/start?plan=plan1&k=${LTOKEN}`), LENV);
  assert.equal(ok.status, 302);
  assert.ok(ok.headers.getSetCookie().some((c) => c.startsWith(`__Host-bot_offer=${LTOKEN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900`)));
  const st = async (q, env = LENV) => (await payStart(new Request(`https://x/pay/start?${q}`), env)).status;
  assert.equal(await st(`plan=plan1&k=${'x'.repeat(40)}`), 404);
  assert.equal(await st('plan=plan1&k='), 404);
  assert.equal(await st(`plan=plan2&k=${LTOKEN}`), 404); // その段に Partnerの価格が無い
  assert.equal(await st(`plan=plan1&k=${LTOKEN}`, { ...LENV, LINK_ENTRY_TOKEN: 'short' }), 404); // 短い合言葉は使わない
  // 記号入り（Cookie が途中で切れる）・長すぎる合言葉は、設定の誤りとして入口を開かない
  const semi = `${'a'.repeat(20)};${'b'.repeat(20)}`;
  assert.equal(await st(`plan=plan1&k=${encodeURIComponent(semi)}`, { ...LENV, LINK_ENTRY_TOKEN: semi }), 404);
  assert.equal(await st(`plan=plan1&k=${'a'.repeat(201)}`, { ...LENV, LINK_ENTRY_TOKEN: 'a'.repeat(201) }), 404);
  assert.equal(await st(`plan=plan1&k=${LTOKEN}`, { ...LENV, STRIPE_LINK_PRICE: undefined }), 404);
  assert.equal(await st(`plan=plan1&k=${LTOKEN}`, { ...LENV, STRIPE_LINK_PRICE: 'price_plan1' }), 404); // 一般の価格を LINK にしない
  assert.equal(await st('plan=plan1'), 302); // 一般の入口はそのまま
});

const cbOffer = (offer) => new Request('https://x/pay/callback?code=c1&state=plan1.n1',
  { headers: { cookie: `__Host-bot_pay=n1${offer === undefined ? '' : `; __Host-bot_offer=${offer}`}` } });

test('Partner用の入口: 印の Cookie が合言葉と同じときだけ、決済の画面を Partner会員の価格で開く。契約の中身（LINEのID・段）は一般と同じ', async () => {
  for (const [offer, env, want] of [
    [LTOKEN, LENV, 'price_link1'],
    [undefined, LENV, 'price_plan1'], // 一般の入口から来た人
  ]) {
    let body;
    const m = mockFetch([...LOGIN_OK('n1'), ['https://api.stripe.com/v1/checkout/sessions', (_u, init) => {
      body = new URLSearchParams(init.body);
      return [200, { url: 'https://checkout.stripe.com/c/pay/cs_test_1' }];
    }]]);
    try {
      const res = await payCallback(cbOffer(offer), env, d1(), quiet);
      assert.equal(res.status, 303);
      assert.equal(body.get('line_items[0][price]'), want, String(offer));
      assert.equal(body.get('subscription_data[metadata][plan]'), 'plan1');
      assert.equal(body.get('subscription_data[metadata][line_user_id]'), U1);
      assert.ok(res.headers.getSetCookie().some((c) => /^__Host-bot_offer=; .*Max-Age=0/.test(c))); // 使ったら消す
    } finally { m.restore(); }
  }
});

test('Partner用の入口: 印の Cookie があるのに合わない・Partnerの価格が無いときは、一般の値段に切り替えずに止め、印を消す', async () => {
  for (const [offer, env] of [
    ['x'.repeat(40), LENV], // 自分で Cookie を書いた
    [LTOKEN, { ...LENV, LINK_ENTRY_TOKEN: 'M'.repeat(40) }], // 手続きの途中で合言葉を替えた
    [LTOKEN, { ...LENV, STRIPE_LINK_PRICE: undefined }],
  ]) {
    const m = mockFetch([]);
    try {
      const res = await payCallback(cbOffer(offer), env, d1(), quiet);
      assert.equal(res.status, 400);
      assert.match(await res.text(), /リンクが正しくありません/);
      const cookies = res.headers.getSetCookie();
      assert.ok(cookies.some((c) => /^__Host-bot_offer=; .*Max-Age=0/.test(c)));
      assert.ok(cookies.some((c) => /^__Host-bot_pay=; .*Max-Age=0/.test(c)));
      assert.equal(m.calls.length, 0); // LINE にも Stripe にも行かない
    } finally { m.restore(); }
  }
});

test('Partner用の入口: LINEログインのやり直しでも印の Cookie を消す', async () => {
  const res = await payCallback(new Request('https://x/pay/callback?code=c1&state=plan1.n1',
    { headers: { cookie: `__Host-bot_pay=other; __Host-bot_offer=${LTOKEN}` } }), LENV, d1(), quiet);
  assert.equal(res.status, 400);
  assert.ok(res.headers.getSetCookie().some((c) => /^__Host-bot_offer=; .*Max-Age=0/.test(c)));
});

test('Partner会員の価格の契約は、通知でも一般と同じ段（plan1）になる', async () => {
  const db = d1();
  assert.equal(priceToPlan(LENV).price_link1, 'plan1');
  assert.equal(await applySubscription(db, subObj({ price: 'price_link1' }), priceToPlan(LENV), { log: quiet }), 'active plan1');
  assert.equal(await isMember(db, U1, 'plan1'), true);
});

// ---- 0円の契約で登録する ----

const ZENV = { ...ENV, STRIPE_ZERO_PRICE: 'price_zero, price_zeroold' };
const Z2P = zeroPrices(ZENV);
const NOW = Date.UTC(2026, 9, 22, 3); // 2026-10-22 12:00 日本時間
const ZERO_PRICE = (id) => ({ id, unit_amount: 0, active: true, recurring: { interval: 'month' }, livemode: false });

// Stripe の模擬。Stripe の Idempotency と同じく、同じ鍵には（失敗も含めて）1回目の返事を返し、中身が違えばエラーにする
function fakeStripe({ customers = {}, subs = {}, prices = {}, subStatus = 'active', fail } = {}) {
  const calls = [];
  const saved = {};
  let n = 0;
  const stripe = async (method, path, params, opts = {}) => {
    calls.push({ method, path, params, opts });
    const k = opts.idempotencyKey;
    if (k && saved[k]) {
      if (saved[k].body !== JSON.stringify(params)) throw new Error(`Stripe ${method} ${path} → 400 idempotency_error`);
      if (saved[k].error) throw saved[k].error;
      return saved[k].out;
    }
    const run = () => {
      if (fail && fail(method, path)) throw new Error(`Stripe ${method} ${path} → 500 api_error`);
      if (method === 'GET' && path.startsWith('/prices/')) return prices[path.slice(8)] ?? ZERO_PRICE(path.slice(8));
      if (method === 'GET' && path.startsWith('/customers?')) {
        const email = new URLSearchParams(path.split('?')[1]).get('email');
        return { data: Object.values(customers).filter((c) => c.email === email) };
      }
      if (method === 'GET' && path.startsWith('/customers/')) return customers[decodeURIComponent(path.slice(11))] ?? { deleted: true };
      if (method === 'POST' && path === '/customers') {
        const c = { id: `cus_new${++n}`, email: params.email, metadata: params.metadata };
        customers[c.id] = c;
        return c;
      }
      if (method === 'GET' && path.startsWith('/subscriptions?')) {
        const cus = new URLSearchParams(path.split('?')[1]).get('customer');
        return { data: Object.values(subs).filter((s) => s.customer === cus) };
      }
      if (method === 'POST' && path === '/subscriptions') {
        const s = { id: `sub_grant${++n}`, object: 'subscription', customer: params.customer, status: subStatus, livemode: false,
          metadata: { ...params.metadata, grant_until: String(params.metadata.grant_until) }, cancel_at: params.cancel_at,
          items: { data: [{ price: { id: params.items[0].price } }] } };
        subs[s.id] = s;
        return s;
      }
      if (method === 'GET' && path.startsWith('/subscriptions/')) return subs[path.slice(15)];
      throw new Error(`unexpected ${method} ${path}`);
    };
    try {
      const out = run();
      if (k) saved[k] = { body: JSON.stringify(params), out };
      return out;
    } catch (error) {
      if (k) saved[k] = { body: JSON.stringify(params), error };
      throw error;
    }
  };
  return { calls, stripe, customers, subs };
}
const gopts = (s, extra = {}) => ({ stripe: s.stripe, priceToPlan: P2P, zeroPrices: Z2P, log: quiet, now: NOW, ...extra });
const G = (code, extra = {}) => ({ email: 'taro@example.com', code, plan: 'plan1', end_date: '2027-10-31', ...extra });

test('0円の契約: 受付番号の人に Stripe の顧客と0円の契約を作り、すぐ使えるようにする。LINEのIDは返さない', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  const s = fakeStripe();
  const logs = [];
  const r = await grantViaStripe(db, G(code, { email: ' Taro@Example.com ', note: '外部販売チャネル 10/22' }), gopts(s, { log: (m) => logs.push(m) }));
  assert.deepEqual(r, { plan: 'plan1', person: `…${U2.slice(-6)}`, end_date: '2027-10-31', status: 'active', active: true });
  assert.doesNotMatch(JSON.stringify(r), /U[0-9a-f]{32}/);
  const cus = s.calls.find((c) => c.method === 'POST' && c.path === '/customers');
  assert.equal(cus.params.email, 'taro@example.com'); // 小文字にそろえる
  assert.equal(cus.params.metadata.line_user_id, U2);
  assert.match(cus.opts.idempotencyKey, /^bot-grant-cus-[0-9a-f]{64}$/);
  const sub = s.calls.find((c) => c.method === 'POST' && c.path === '/subscriptions');
  assert.deepEqual(sub.params.items, [{ price: 'price_zero', quantity: 1 }]);
  const until = Date.UTC(2027, 9, 31, 15) / 1000; // 2027-10-31 の日本時間24時
  assert.equal(sub.params.cancel_at, until);
  assert.deepEqual(sub.params.metadata, { line_user_id: U2, plan: 'plan1', granted_by: 'members', grant_until: until, note: '外部販売チャネル 10/22' });
  assert.match(sub.opts.idempotencyKey, /^bot-grant-sub-[0-9a-f]{64}$/);
  assert.ok(s.calls.some((c) => c.method === 'GET' && c.path === '/subscriptions/sub_grant2')); // 作った後に取り直す
  assert.equal(await isMember(db, U2, 'plan1'), true);
  const row = (await listMembers(db)).find((x) => x.source === 'stripe');
  assert.equal(row.note, '0円・2027-10-31まで 外部販売チャネル 10/22');
  assert.ok(logs.some((m) => m.startsWith('[BotAlert] 0円の登録')));
});

test('0円の契約: 段は必ず選ぶ。2回目は「登録済み」で止まり、Stripe には1つだけ', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan3');
  const s = fakeStripe();
  await assert.rejects(grantViaStripe(db, G(code, { plan: undefined }), gopts(s)), /段を選んでください/);
  await grantViaStripe(db, G(code, { plan: 'plan2' }), gopts(s));
  assert.equal(await isMember(db, U2, 'plan2'), true);
  await assert.rejects(grantViaStripe(db, G(code, { plan: 'plan2' }), gopts(s)), /0円の契約ですでに登録済み/);
  assert.equal(s.calls.filter((c) => c.method === 'POST' && c.path === '/subscriptions').length, 1);
});

test('0円の契約: 通知（作成・更新・終わり）が来ても段とメモが保たれ、終わりで外れる', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  const s = fakeStripe();
  await grantViaStripe(db, G(code), gopts(s));
  const sub = s.subs.sub_grant2;
  const o = { priceToPlan: P2P, zeroPrices: Z2P, fetchSubscription: async (id) => s.subs[id], log: quiet };
  assert.equal(await handleStripeEvent(db, subEvent('customer.subscription.created', sub), o), 'active plan1');
  assert.equal(await handleStripeEvent(db, subEvent('customer.subscription.updated', sub), o), 'active plan1');
  assert.equal((await listMembers(db)).find((x) => x.source === 'stripe').note, '0円・2027-10-31まで');
  s.subs.sub_grant2 = { ...sub, status: 'canceled' };
  await handleStripeEvent(db, subEvent('customer.subscription.deleted', s.subs.sub_grant2), o);
  assert.equal(await isMember(db, U2, 'plan1'), false);
});

test('0円の価格は、管理画面から作ったままの契約でしか使えない（印なし・解約予定の取り消し・延長・段の印の改ざん・設定に無い価格）', async () => {
  const db = d1();
  const opts = { live: false, log: quiet, zeroPrices: Z2P };
  const until = Date.UTC(2027, 0, 31, 15) / 1000;
  const grant = (over = {}) => ({ ...subObj({ id: 'sub_g', user: U2, price: 'price_zero' }), cancel_at: until,
    metadata: { line_user_id: U2, plan: 'plan1', granted_by: 'members', grant_until: String(until) }, ...over });
  // 印の無い契約（払っている人がお客さまページで0円に替えた）
  assert.equal(await applySubscription(db, subObj({ price: 'price_zero' }), P2P, opts), 'skip: unknown price');
  await applySubscription(db, subObj(), P2P, opts);
  assert.equal(await applySubscription(db, subObj({ price: 'price_zero' }), P2P, opts), 'unknown_price plan1');
  assert.equal(await isMember(db, U1, 'plan1'), false);
  // 作ったままなら使える
  assert.equal(await applySubscription(db, grant(), P2P, opts), 'active plan1');
  // 解約予定を取り消した（cancel_at が消えた）・延ばした・0円どうしで上の段に替えた → 使えない
  assert.equal(await applySubscription(db, grant({ cancel_at: null }), P2P, opts), 'unknown_price plan1');
  assert.equal(await applySubscription(db, grant({ cancel_at: until + 86400 }), P2P, opts), 'unknown_price plan1');
  // 段の印が段でない・設定に無い価格に替えた → 使えない。段の変更はできない（0円の価格は1つで、段は metadata）
  assert.equal(await applySubscription(db, grant({ metadata: { ...grant().metadata, plan: 'free' } }), P2P, opts), 'unknown_price plan1');
  assert.equal(await applySubscription(db, grant({ items: { data: [{ price: { id: 'price_other0' } }] } }), P2P, opts), 'unknown_price plan1');
  // 設定の2つ目以降の0円の価格（差し替え前の旧価格）でも使える
  assert.equal(await applySubscription(db, grant({ items: { data: [{ price: { id: 'price_zeroold' } }] } }), P2P, opts), 'active plan1');
  // 印の無い上の段の契約（metadata.plan=plan3）が0円の価格に替わっても、metadata.plan だけでは段にならない
  const paid3 = { ...subObj({ id: 'sub_p3', user: U3, price: 'price_zero' }), metadata: { line_user_id: U3, plan: 'plan3' } };
  assert.equal(await applySubscription(db, paid3, P2P, opts), 'skip: unknown price');
  assert.equal(await isMember(db, U3, 'plan3'), false);
  // 運営がダッシュボードで印のある0円の契約の段（metadata.plan）を替えたら、その段に移る
  assert.equal(await applySubscription(db, grant({ metadata: { ...grant().metadata, plan: 'plan3' } }), P2P, opts), 'active plan3');
  assert.equal(await isMember(db, U2, 'plan3'), true);
  assert.equal(await isMember(db, U2, 'plan1'), false);
  // 印のある0円の契約を有料の価格に替えた → 価格の段が先に効く
  assert.equal(await applySubscription(db, grant({ metadata: { ...grant().metadata, plan: 'plan3' }, items: { data: [{ price: { id: 'price_plan2' } }] } }), P2P, opts), 'active plan2');
  await applySubscription(db, grant(), P2P, opts);
  // 早めに終わる（cancel_at が前に来る）のは使えるまま
  assert.equal(await applySubscription(db, grant({ cancel_at: until - 86400 }), P2P, opts), 'active plan1');
  // 0円の価格の対応を渡さない呼び出し（決済完了の画面）では、印があっても段に結びつかない
  const db2 = d1();
  assert.equal(await applySubscription(db2, grant(), P2P, { live: false, log: quiet }), 'skip: unknown price');
});

test('0円の契約: 前に Stripe で払った人は同じ顧客を使い、メールが違えば作らずに止める（メールは一部だけ見せる）', async () => {
  const db = d1();
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj({ status: 'canceled' }) }).opts());
  const code = await claimCodeFor(db, U1, 'plan1');
  const s = fakeStripe({ customers: { cus_1: { id: 'cus_1', email: 'Old@Example.com' } } });
  await assert.rejects(grantViaStripe(db, G(code, { email: 'new@example.com' }), gopts(s)), (e) => /別のメール（O\*\*\*@Example\.com）/.test(e.message) && !/Old@/.test(e.message));
  assert.ok(!s.calls.some((c) => c.method === 'POST'));
  await grantViaStripe(db, G(code, { email: 'old@example.com' }), gopts(s));
  assert.equal(s.calls.find((c) => c.method === 'POST' && c.path === '/subscriptions').params.customer, 'cus_1');
  assert.ok(!s.calls.some((c) => c.method === 'POST' && c.path === '/customers'));
});

test('0円の契約: 顧客が消されていたら作り直す。Stripe 側に終わっていない有料の契約があれば作らない', async () => {
  const db = d1();
  await handleStripeEvent(db, checkoutEvent(), stripeState({ sub_1: subObj({ status: 'canceled' }) }).opts());
  const code = await claimCodeFor(db, U1, 'plan1');
  const s = fakeStripe({ customers: { cus_1: { id: 'cus_1', deleted: true } } });
  await grantViaStripe(db, G(code), gopts(s));
  assert.ok(s.calls.some((c) => c.method === 'POST' && c.path === '/customers'));

  const db2 = d1();
  const code2 = await claimCodeFor(db2, U2, 'plan1');
  const s2 = fakeStripe({ customers: { cus_p: { id: 'cus_p', email: 'taro@example.com', metadata: { line_user_id: U2 } } },
    subs: { sub_p: { id: 'sub_p', customer: 'cus_p', status: 'past_due', metadata: { line_user_id: U2 } } } });
  await assert.rejects(grantViaStripe(db2, G(code2), gopts(s2)), /終わっていない契約があります/);
  assert.ok(!s2.calls.some((c) => c.method === 'POST'));
});

test('0円の契約: 契約の作成で失敗しても、押し直しで顧客を増やさず、10分後には同じ内容で作れる（Stripe は失敗の返事も鍵ごとに保存する）', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  let failing = true;
  const s = fakeStripe({ fail: (m, p) => failing && m === 'POST' && p === '/subscriptions' });
  await assert.rejects(grantViaStripe(db, G(code), gopts(s)), /Stripe POST \/subscriptions → 500/);
  assert.equal(await isMember(db, U2, 'plan1'), false);
  failing = false;
  // 同じ10分のうちは保存された失敗が返る
  await assert.rejects(grantViaStripe(db, G(code), gopts(s)), /500/);
  // メモを直すと別の鍵になり、すぐ作れる。顧客は Stripe でメールから見つけて使い回す
  await grantViaStripe(db, G(code, { note: '直した' }), gopts(s));
  assert.equal(await isMember(db, U2, 'plan1'), true);
  assert.equal(s.calls.filter((c) => c.method === 'POST' && c.path === '/customers').length, 1);

  const db2 = d1();
  const code2 = await claimCodeFor(db2, U1, 'plan1');
  let f2 = true;
  const s2 = fakeStripe({ fail: (m, p) => f2 && m === 'POST' && p === '/subscriptions' });
  await assert.rejects(grantViaStripe(db2, G(code2), gopts(s2)));
  f2 = false;
  await grantViaStripe(db2, G(code2), gopts(s2, { now: NOW + 600000 })); // 10分後
  assert.equal(await isMember(db2, U1, 'plan1'), true);
});

test('0円の契約: 前の押し直しで Stripe に作れていた0円の契約は、作り直さずにそれを使う', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  const until = Date.UTC(2027, 9, 31, 15) / 1000;
  const s = fakeStripe({
    customers: { cus_x: { id: 'cus_x', email: 'taro@example.com', metadata: { line_user_id: U2 } } },
    subs: { sub_x: { id: 'sub_x', object: 'subscription', customer: 'cus_x', status: 'active', livemode: false, cancel_at: until,
      metadata: { line_user_id: U2, plan: 'plan1', granted_by: 'members', grant_until: String(until) }, items: { data: [{ price: { id: 'price_zero' } }] } } },
  });
  const r = await grantViaStripe(db, G(code), gopts(s));
  assert.equal(r.active, true);
  assert.ok(!s.calls.some((c) => c.method === 'POST'));
  assert.equal(await isMember(db, U2, 'plan1'), true);
});

test('0円の契約: 入力の誤り・0円でない価格・有効な手入力がある人は、Stripe に何も作らない', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  const s = fakeStripe();
  const bad = async (body, re) => assert.rejects(grantViaStripe(db, G(code, body), gopts(s)), re);
  await bad({ email: 'not-an-email' }, /メールアドレス/);
  await bad({ email: 'a@example.com<script>' }, /メールアドレス/);
  await bad({ code: 'ZZZZ-ZZZZ' }, /見つかりません/);
  await bad({ plan: 'free' }, /段を選んでください/);
  await bad({ end_date: '2027-02-30' }, /終わりの日の形/);
  await bad({ end_date: '2027/01/31' }, /終わりの日の形/);
  await bad({ end_date: '2026-10-21' }, /過ぎています/);
  await bad({ end_date: '2030-01-01' }, /3年先まで/);
  await bad({ note: 'x'.repeat(201) }, /200字/);
  const paidPrice = fakeStripe({ prices: { price_zero: { ...ZERO_PRICE('price_zero'), unit_amount: 5000 } } });
  await assert.rejects(grantViaStripe(db, G(code), gopts(paidPrice)), /使える0円の月額の価格ではありません/);
  assert.ok(!paidPrice.calls.some((c) => c.method === 'POST'));
  const db3 = d1();
  const code3 = await claimCodeFor(db3, U2, 'plan1');
  await assert.rejects(grantViaStripe(db3, G(code3, { plan: 'plan3' }), { ...gopts(s), zeroPrices: [] }), /0円の価格が設定にありません/);
  await registerManual(db, { code });
  await bad({}, /すでに有効な登録/);
  assert.ok(!s.calls.some((c) => c.method === 'POST'));
});

test('0円の契約: 状態が有効にならなければ「登録しました」にせず知らせる', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  const logs = [];
  const r = await grantViaStripe(db, G(code), gopts(fakeStripe({ subStatus: 'incomplete' }), { log: (m) => logs.push(m) }));
  assert.equal(r.active, false);
  assert.equal(await isMember(db, U2, 'plan1'), false);
  assert.ok(logs.some((m) => m.startsWith('[BotAlert] 0円の契約')));
});

test('0円の契約: 前に作れていた契約と段・終わりの日が違えば、使い回さずに止める', async () => {
  const db = d1();
  const code = await claimCodeFor(db, U2, 'plan1');
  const until = Date.UTC(2027, 9, 31, 15) / 1000;
  const s = fakeStripe({
    customers: { cus_x: { id: 'cus_x', email: 'taro@example.com', metadata: { line_user_id: U2 } } },
    subs: { sub_x: { id: 'sub_x', object: 'subscription', customer: 'cus_x', status: 'active', livemode: false, cancel_at: until,
      metadata: { line_user_id: U2, plan: 'plan3', granted_by: 'members', grant_until: String(until) }, items: { data: [{ price: { id: 'price_zero' } }] } } },
  });
  await assert.rejects(grantViaStripe(db, G(code), gopts(s)), /plan3・2027-10-31まで の0円の契約ができています/);
  await assert.rejects(grantViaStripe(db, G(code, { plan: 'plan3', end_date: '2027-11-30' }), gopts(s)), /plan3・2027-10-31まで/);
  assert.ok(!s.calls.some((c) => c.method === 'POST'));
  assert.equal(await isMember(db, U2, 'plan1'), false);
});

test('終わった0円の契約は、cancel_at が変わっていても「終わった」と書く', async () => {
  const db = d1();
  const until = Date.UTC(2027, 0, 31, 15) / 1000;
  const g = { ...subObj({ id: 'sub_g', user: U2, price: 'price_zero' }), cancel_at: until,
    metadata: { line_user_id: U2, plan: 'plan1', granted_by: 'members', grant_until: String(until) } };
  const logs = [];
  const opts = { live: false, log: (m) => logs.push(m), zeroPrices: Z2P };
  await applySubscription(db, g, P2P, opts);
  assert.equal(await applySubscription(db, { ...g, status: 'canceled', cancel_at: null }, P2P, opts), 'canceled plan1');
  assert.equal(logs.length, 0);
  assert.equal(await isMember(db, U2, 'plan1'), false);
});
