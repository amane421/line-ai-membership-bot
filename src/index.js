// AI Membership Bot — 公式LINEの1対1の質問にClaude Haiku 5.5で答えるCloudflare Worker。
// 受け口: POST /webhook/free（無料の公式LINE）・POST /webhook/plan1〜plan3。
// 有料の登録: GET /pay/*（LINEログイン→Stripe Checkout）・POST /stripe/webhook（Stripe の通知）・GET /members（運営の管理画面）。
// Async LLM answer generation via Cloudflare Queues so webhooks return 200 immediately.

import Anthropic from '@anthropic-ai/sdk';
import knowledge from '../knowledge/knowledge.md';
import judgment from '../knowledge/judgment.md';
import {
  handleEvent, cleanup, exportLogs, parseExportParams, authorized, ExportParamError,
  answerBookForPrompt, listAnswerBook, correctAnswer,
} from './bot.js';
import { verifySignature, lineReply, linePush, lineLoading } from './line.js';
import { systemBlocks } from './prompt.js';
import { makeAsk } from './ai.js';
import { PAID_PLANS, isMember, activePlansOf, claimCodeFor, handleStripeEvent, listMembers, registerManual, endManual, grantViaStripe, MemberError } from './members.js';
import { verifyStripeSignature, stripeKey, stripeApi } from './stripe.js';
import { payStart, payCallback, payDone, payCanceled, priceToPlan, zeroPrices, planLabel, addFriendUrl } from './pay.js';
import { MEMBERS_PAGE } from './members_page.js';

const MODEL = 'claude-haiku-5-5';

function accountConfig(env, account) {
  if (account === 'free') {
    return {
      account,
      isPaid: false,
      requireConsent: env.REQUIRE_CONSENT === 'true',
      dailyLimit: Number(env.FREE_DAILY_LIMIT || 3),
      plansUrl: env.PLANS_URL,
      secret: env.FREE_CHANNEL_SECRET,
      token: env.FREE_CHANNEL_ACCESS_TOKEN,
    };
  }
  // 有料の段。中身は無料と同じで、違いは回数（見せない安全上限）と、登録した人にだけ答えること
  if (PAID_PLANS.includes(account)) {
    const P = account.toUpperCase();
    if (!env[`${P}_CHANNEL_SECRET`]) return null; // まだ開設していない段は 404
    return {
      account,
      isPaid: true,
      requireConsent: env.REQUIRE_CONSENT === 'true',
      dailyLimit: Number(env.PAID_DAILY_LIMIT || 200),
      plansUrl: env.PLANS_URL,
      freeLineUrl: env.FREE_LINE_URL,
      secret: env[`${P}_CHANNEL_SECRET`],
      token: env[`${P}_CHANNEL_ACCESS_TOKEN`],
    };
  }
  return null;
}

function depsFor(env, config) {
  // 再試行なし（失敗は回数に数えず「もう一度送って」と返す）。時間の上限は ai.js が1回ごとに渡す
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0 });
  return {
    db: env.DB,
    config,
    ask: makeAsk({
      client,
      model: MODEL,
      system: systemBlocks(judgment, knowledge),
    }),
    answerBook: () => answerBookForPrompt(env.DB),
    isMember: config.isPaid ? (userId) => isMember(env.DB, userId, config.account) : undefined,
    claimCode: config.isPaid ? (userId) => claimCodeFor(env.DB, userId, config.account) : undefined,
    // 段を移った人が元の段の公式LINEに話しかけたときの案内
    movedTo: config.isPaid ? async (userId) => {
      const plan = (await activePlansOf(env.DB, userId)).find((p) => p !== config.account);
      return plan ? { label: planLabel(env, plan), url: addFriendUrl(env, plan) } : null;
    } : undefined,
    loading: (userId) => lineLoading(config.token, userId, 60),
    reply: (replyToken, msgs) => lineReply(config.token, replyToken, msgs),
    push: (to, msgs) => linePush(config.token, to, msgs),
  };
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

async function runEvents(env, account, events) {
  const config = accountConfig(env, account);
  if (!config) return;
  const deps = depsFor(env, config);
  await Promise.allSettled(events.map((ev) =>
    handleEvent(ev, deps).catch((e) => console.log(`[MembershipBot] イベント処理で例外: ${e?.stack ?? e}`))));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Admin log export and answer-book endpoints (Authorization: Bearer EXPORT_TOKEN / ANSWERS_TOKEN)
    if (url.pathname.startsWith('/admin/')) {
      if (!env.EXPORT_TOKEN || !env.EXPORT_SALT) return new Response('not configured', { status: 503 });
      // 長さが違えば不一致。同じ長さなら timingSafeEqual で比べる（比較時間から合言葉が漏れない）
      if (!authorized(request.headers.get('authorization'), env.EXPORT_TOKEN, (x, y) => crypto.subtle.timingSafeEqual(x, y))) return new Response('unauthorized', { status: 401 });
      try {
        // GET /admin/export?after_id=N … 質問の記録の取り込み
        if (request.method === 'GET' && url.pathname === '/admin/export') {
          return json(await exportLogs(env.DB, { ...parseExportParams(url.searchParams), salt: env.EXPORT_SALT }));
        }
        // GET /admin/answers?status=uncorrected … 回答集の一覧（週1回の補正の材料）
        if (request.method === 'GET' && url.pathname === '/admin/answers') {
          return json({ rows: await listAnswerBook(env.DB, url.searchParams.get('status') || undefined) });
        }
        // POST /admin/answers/{id} {"status":"corrected","answer":"…","topic":"…"} … 補正（rejected で外す）
        // 補正は全員への答えに効くので、読むだけの合言葉（EXPORT_TOKEN・裏側の 外部ログ基盤 も持つ）とは別の合言葉 ANSWERS_TOKEN も要る
        const m = url.pathname.match(/^\/admin\/answers\/(\d+)$/);
        if (request.method === 'POST' && m) {
          if (!env.ANSWERS_TOKEN) return new Response('not configured', { status: 503 });
          if (!authorized(request.headers.get('x-answers-token') && `Bearer ${request.headers.get('x-answers-token')}`, env.ANSWERS_TOKEN, (x, y) => crypto.subtle.timingSafeEqual(x, y))) return new Response('unauthorized', { status: 401 });
          let body;
          try { body = await request.json(); } catch (_) { throw new ExportParamError('body must be JSON'); }
          return json(await correctAnswer(env.DB, Number(m[1]), body || {}));
        }
        return new Response('not found', { status: 404 });
      } catch (e) {
        if (e instanceof ExportParamError) return new Response(e.message, { status: 400 });
        throw e;
      }
    }

    // Stripe の通知（決済完了・契約の変更・解約）。署名を確かめてから登録に反映する
    if (url.pathname === '/stripe/webhook') {
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      if (!env.STRIPE_WEBHOOK_SECRET) return new Response('not configured', { status: 503 });
      const payload = await request.text();
      if (!(await verifyStripeSignature(env.STRIPE_WEBHOOK_SECRET, payload, request.headers.get('stripe-signature')))) {
        return new Response('bad signature', { status: 400 });
      }
      let event;
      try { event = JSON.parse(payload); } catch (_) { return new Response('bad json', { status: 400 }); }
      // 失敗したら 500 を返し、Stripe に再送させる（反映は何度やっても同じ結果になる）
      const key = stripeKey(env);
      if (!key) return new Response('not configured', { status: 503 });
      // 通知はきっかけだけ。契約の中身は Stripe から取り直して反映する
      const result = await handleStripeEvent(env.DB, event, {
        priceToPlan: priceToPlan(env),
        zeroPrices: zeroPrices(env),
        fetchSubscription: (id) => stripeApi(key, 'GET', `/subscriptions/${id}`),
        live: /^(sk|rk)_live_/.test(key),
      });
      console.log(`[MembershipBot] Stripe ${event.type} ${event.id}: ${result}`);
      return json({ received: true });
    }

    if (request.method === 'GET' && url.pathname === '/pay/start') return payStart(request, env);
    if (request.method === 'GET' && url.pathname === '/pay/callback') return payCallback(request, env, env.DB);
    if (request.method === 'GET' && url.pathname === '/pay/done') return payDone(request, env, env.DB);
    if (request.method === 'GET' && url.pathname === '/pay/canceled') return payCanceled();

    // 運営の管理画面（外部販売チャネル で買った人の手入力の登録・解除）。合言葉は MEMBERS_TOKEN
    if (request.method === 'GET' && url.pathname === '/members') {
      return new Response(MEMBERS_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" } });
    }
    if (url.pathname.startsWith('/members/api/')) {
      // 合言葉1つで登録できる口なので、短い合言葉では開かない
      if (!env.MEMBERS_TOKEN || env.MEMBERS_TOKEN.length < 32) return new Response('not configured', { status: 503 });
      if (!authorized(request.headers.get('authorization'), env.MEMBERS_TOKEN, (x, y) => crypto.subtle.timingSafeEqual(x, y))) return new Response('unauthorized', { status: 401 });
      try {
        if (request.method === 'GET' && url.pathname === '/members/api/list') return json({ rows: await listMembers(env.DB) });
        if (request.method === 'POST' && (url.pathname === '/members/api/register' || url.pathname === '/members/api/end')) {
          let body;
          try { body = await request.json(); } catch (_) { throw new MemberError('body must be JSON'); }
          body = body || {};
          return json(url.pathname.endsWith('/register') ? await registerManual(env.DB, body) : await endManual(env.DB, body.key));
        }
        // 外部販売チャネル で買った人を Stripe に0円の契約として登録する
        if (request.method === 'POST' && url.pathname === '/members/api/grant') {
          const key = stripeKey(env);
          if (!key) return new Response('Stripe の鍵が入っていません', { status: 503 });
          let body;
          try { body = await request.json(); } catch (_) { throw new MemberError('body must be JSON'); }
          try {
            return json(await grantViaStripe(env.DB, body || {}, {
              stripe: (method, path, params, opts) => stripeApi(key, method, path, params, opts),
              priceToPlan: priceToPlan(env), zeroPrices: zeroPrices(env), live: /^(sk|rk)_live_/.test(key),
            }));
          } catch (e) {
            if (e instanceof MemberError) throw e;
            console.log(`[BotAlert] 0円の契約を作れなかった: ${e?.message ?? e}`);
            // 画面に出すのは Stripe の応答の種類だけ
            const why = e?.name === 'TimeoutError' ? 'Stripe の応答が遅れています'
              : String(e?.message ?? '').startsWith('Stripe ') ? `Stripe がエラーを返しました（${e.message}）` : '中で失敗しました';
            return new Response(`${why}。少し待ってもう一度押してください（Stripe に作れていた分は、押し直したときに見つけて使うので二重には作られません）。10分たっても同じなら運営の担当に伝えてください`, { status: 502 });
          }
        }
        return new Response('not found', { status: 404 });
      } catch (e) {
        if (e instanceof MemberError) return new Response(e.message, { status: 400 });
        throw e;
      }
    }

    const m = url.pathname.match(/^\/webhook\/([a-z0-9]+)$/);
    if (request.method !== 'POST' || !m) return new Response('not found', { status: 404 });
    const config = accountConfig(env, m[1]);
    if (!config) return new Response('not found', { status: 404 });

    const bodyText = await request.text();
    if (!(await verifySignature(config.secret, bodyText, request.headers.get('x-line-signature')))) {
      return new Response('bad signature', { status: 403 });
    }
    const events = JSON.parse(bodyText).events || [];
    // LINEへはすぐ200を返し、答えは Queues の側で作る。Queues が無い環境（手元の試験）では従来どおり waitUntil で処理する。
    // 出来事は1件ずつ入れ、受け手も1件ずつ処理する
    if (env.ANSWER_QUEUE && events.length) {
      await env.ANSWER_QUEUE.sendBatch(events.map((ev) => ({ body: { account: config.account, events: [ev] } })));
    } else {
      ctx.waitUntil(runEvents(env, config.account, events));
    }
    return new Response('ok');
  },

  // Queues の受け手。失敗しても再送しない（同じ質問に二度答えないため。LINEの再送は webhookEventId で弾く）
  async queue(batch, env) {
    await Promise.allSettled(batch.messages.map(async (msg) => {
      try {
        await runEvents(env, msg.body.account, msg.body.events);
      } finally {
        msg.ack();
      }
    }));
  },

  async scheduled(_controller, env) {
    await cleanup(env.DB, Date.now(), Number(env.LOG_RETENTION_DAYS || 90));
  },
};
