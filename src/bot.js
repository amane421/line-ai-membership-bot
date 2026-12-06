// AI Membership Botの判断の本体。LINE・D1・Anthropicは引数で受け取る（試験で差し替えるため）。

import * as T from './texts.js';
import { text, CONSENT_BUTTONS } from './line.js';

const MEMORY_TURNS = 3;               // 会話の記憶は直前3往復
const REPLY_DEADLINE_MS = 55 * 1000;  // 返信トークンは1分。余裕を見て55秒を過ぎたらプッシュ
const PUSH_ALERT_THRESHOLD = 100;     // 無料プラン月200通の半分
const LINE_TEXT_MAX = 5000;

export function jstDate(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// 今の版の同意文に同意しているか。文を変えて版を上げたら、同意を取り直す
async function hasConsent(db, account, userId) {
  const r = await db.prepare('SELECT status, text_version FROM consents WHERE account=? AND user_id=?').bind(account, userId).first();
  return !!r && r.status === 'agreed' && r.text_version === T.CONSENT_VERSION;
}

async function setConsent(db, account, userId, status) {
  await db.prepare(
    `INSERT INTO consents (account, user_id, status, text_version, decided_at) VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(account, user_id) DO UPDATE SET status=excluded.status, text_version=excluded.text_version, decided_at=excluded.decided_at`)
    .bind(account, userId, status, T.CONSENT_VERSION).run();
}

// 上限未満なら1つ数えて true。条件付きUPSERTなので同時に届いても上限を超えない。
async function reserve(db, account, userId, date, limit) {
  const { results } = await db.prepare(
    `INSERT INTO daily_usage (account, user_id, jst_date, count) VALUES (?, ?, ?, 1)
     ON CONFLICT(account, user_id, jst_date) DO UPDATE SET count = count + 1 WHERE daily_usage.count < ?
     RETURNING count`)
    .bind(account, userId, date, limit).all();
  return results.length > 0;
}

// 数えない「続き」も、その日に数えた質問の数までに抑える（「続き」を同時に連打しても1つしか通らない）
async function reserveFree(db, account, userId, date) {
  const { results } = await db.prepare(
    'UPDATE daily_usage SET free_cont = free_cont + 1 WHERE account=? AND user_id=? AND jst_date=? AND free_cont < count RETURNING free_cont')
    .bind(account, userId, date).all();
  return results.length > 0;
}

// 「断った返事」はAIの申告で決まり利用者が誘導できるので、数えない数を1日の上限と同じ数までに抑える
async function reserveDeclined(db, account, userId, date, limit) {
  const { results } = await db.prepare(
    'UPDATE daily_usage SET declined_free = declined_free + 1 WHERE account=? AND user_id=? AND jst_date=? AND declined_free < ? RETURNING declined_free')
    .bind(account, userId, date, limit).all();
  return results.length > 0;
}

async function refund(db, account, userId, date, free) {
  const col = free ? 'free_cont' : 'count';
  await db.prepare(`UPDATE daily_usage SET ${col} = ${col} - 1 WHERE account=? AND user_id=? AND jst_date=? AND ${col} > 0`)
    .bind(account, userId, date).run();
}

async function usedToday(db, account, userId, date) {
  const r = await db.prepare('SELECT count FROM daily_usage WHERE account=? AND user_id=? AND jst_date=?').bind(account, userId, date).first();
  return r ? r.count : 0;
}

async function recentTurns(db, account, userId, date) {
  const { results } = await db.prepare(
    'SELECT question, answer, free_continuation FROM turns WHERE account=? AND user_id=? AND jst_date=? ORDER BY id DESC LIMIT ?')
    .bind(account, userId, date, MEMORY_TURNS).all();
  return results.reverse();
}

// 「続き」を数えないのは、直前の返事に続きがあり、かつ直前が数えなかった「続き」ではないときだけ（続きの連打で上限を抜けないように）
function isFreeContinuation(question, turns) {
  if (question.trim() !== T.KEYWORD_CONTINUE) return false;
  const last = turns[turns.length - 1];
  return !!last && last.answer.includes(`『${T.KEYWORD_CONTINUE}』`) && !last.free_continuation;
}

/**
 * LINEのイベント1件を処理する。
 * deps: { db, config: {account, dailyLimit, plansUrl, isPaid}, ask(messages) → {text}|{refused:true}, reply(messages), push(messages), now(), log }
 */
export async function handleEvent(ev, deps) {
  const { db, config, now = Date.now, log = console.log } = deps;
  const { account } = config;
  const src = ev.source || {};
  if (src.type !== 'user' || !src.userId) return { kind: 'ignored' };
  const userId = src.userId;

  if (ev.webhookEventId) {
    const r = await db.prepare('INSERT OR IGNORE INTO processed_events (event_id) VALUES (?)').bind(ev.webhookEventId).run();
    if (r.meta.changes === 0) return { kind: 'duplicate' };
  }

  const reply = (msgs) => deps.reply(ev.replyToken, msgs);
  const consentPrompt = (lead) => reply([text(lead ? `${lead}\n\n${T.CONSENT_TEXT}` : T.CONSENT_TEXT, CONSENT_BUTTONS)]);

  // 仕組みは残し、設定 REQUIRE_CONSENT=true で戻せる。オフのときは友だち追加に何も返さない（あいさつはLINEの管理画面で設定）
  if (ev.type === 'follow') {
    if (!config.requireConsent) return { kind: 'ignored' };
    await consentPrompt();
    return { kind: 'consent_prompt' };
  }

  if (ev.type === 'postback') {
    if (!config.requireConsent) return { kind: 'ignored' }; // 同意ボタンを切っているときは、古いトークに残ったボタンにも反応しない
    const data = ev.postback?.data;
    if (data === 'consent=yes') { await setConsent(db, account, userId, 'agreed'); await reply([text(T.CONSENT_AGREED)]); return { kind: 'consent_agreed' }; }
    if (data === 'consent=no') { await setConsent(db, account, userId, 'declined'); await reply([text(T.CONSENT_DECLINED, CONSENT_BUTTONS)]); return { kind: 'consent_declined' }; }
    return { kind: 'ignored' };
  }

  if (ev.type !== 'message') return { kind: 'ignored' };

  // 有料の公式LINEは、その段に登録のある人にだけ答える。登録の無い人の質問は保存もAnthropicへの送信もせず、
  // 無料のLINEの案内と受付番号（外部販売チャネル で買った人を運営が登録するため）を返す
  if (config.isPaid && !(await deps.isMember(userId))) {
    const moved = deps.movedTo ? await deps.movedTo(userId) : null;
    if (moved) {
      await reply([text(T.PAID_MOVED(moved.label, moved.url))]);
      return { kind: 'moved' };
    }
    await reply([text(T.PAID_NOT_MEMBER(config.freeLineUrl, await deps.claimCode(userId)))]);
    return { kind: 'not_member' };
  }

  // 同意前の質問は保存もAnthropicへの送信もせず、ボタンをもう一度返す
  if (config.requireConsent && !(await hasConsent(db, account, userId))) {
    await consentPrompt(T.CONSENT_REQUIRED);
    return { kind: 'consent_required' };
  }

  if (ev.message?.type !== 'text') {
    await reply([text(T.TEXT_ONLY)]);
    return { kind: 'text_only' };
  }

  const question = ev.message.text;
  const date = jstDate(now());

  if (question.trim() === T.KEYWORD_EXAMPLES) { await reply([text(T.EXAMPLES)]); return { kind: 'examples' }; }
  if (question.trim() === T.KEYWORD_REMAINING && !config.isPaid) {
    const left = Math.max(0, config.dailyLimit - (await usedToday(db, account, userId, date)));
    await reply([text(T.REMAINING(left, config.dailyLimit))]);
    return { kind: 'remaining' };
  }

  // 同意後の質問は、上限を超えたものも含めて全部記録する。
  // 結果（答えた・上限・断り・エラー）と答えの文は、決まった時点で同じ行に書き足す。
  const logRow = await db.prepare('INSERT INTO question_log (account, user_id, question, outcome) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(account, userId, question, 'pending').first();
  const record = (outcome, answer = null) =>
    db.prepare('UPDATE question_log SET outcome=?, answer=? WHERE id=?').bind(outcome, answer, logRow.id).run();

  const turns = await recentTurns(db, account, userId, date);
  const free = isFreeContinuation(question, turns) && (await reserveFree(db, account, userId, date));
  if (!free && !(await reserve(db, account, userId, date, config.dailyLimit))) {
    await reply([text(config.isPaid ? T.PAID_SAFETY_LIMIT : T.FREE_LIMIT_REACHED(config.dailyLimit, config.plansUrl))]);
    await record('limit');
    return { kind: 'limit' };
  }

  const messages = [];
  for (const t of turns) messages.push({ role: 'user', content: t.question }, { role: 'assistant', content: t.answer });
  messages.push({ role: 'user', content: question });

  // 答えを作っている間、LINEに「入力中…」を出す（通数に数えない・最大60秒）。
  // 待たずにAIの呼び出しと並べて走らせ、失敗しても答えは続ける
  const loading = deps.loading ? deps.loading(userId).catch(() => {}) : null;

  let result;
  try {
    result = await deps.ask(messages, deps.answerBook ? await deps.answerBook() : []);
  } catch (e) {
    log(`[MembershipBot] AIの呼び出しに失敗: ${e?.status ?? ''} ${e?.message ?? e}`);
    result = null;
    // APIのクレジットを使い切ると、月が替わるまで止まる。
    // 利用者には混み合いの決まった返事を出し、回数に数えない（ほかのエラーと同じく1つ戻す）
    if (/credit balance is too low/i.test(String(e?.message ?? ''))) {
      log('[BotAlert] Anthropic のAPIクレジットが足りず、答えを作れなかった（月が替わると戻る。急ぐなら Console でクレジットを足す）');
      if (loading) await loading;
      await refund(db, account, userId, date, free);
      await sendAnswer(ev, deps, T.BUSY_REPLY);
      await record('no_credit');
      return { kind: 'no_credit' };
    }
  }
  if (loading) await loading;

  if (!result || result.refused) {
    await refund(db, account, userId, date, free);
    await sendAnswer(ev, deps, result ? T.REFUSAL_REPLY : T.ERROR_REPLY);
    await record(result ? 'refused' : 'error');
    return { kind: result ? 'refused' : 'error' };
  }

  const answer = result.text.slice(0, LINE_TEXT_MAX);
  // 「答えない範囲」で断った返事は数えない。会話の記憶にも残さない
  if (result.declined) {
    const uncounted = await reserveDeclined(db, account, userId, date, config.dailyLimit);
    if (uncounted) await refund(db, account, userId, date, free);
    const via = await sendAnswer(ev, deps, answer);
    // 数える側の断りでも、LINE側の障害（5xx）で届かなかったときは数えない（通常の答えと同じ扱い）
    if (via === 'failed_server' && !uncounted) await refund(db, account, userId, date, free);
    await record(via.startsWith('failed') ? 'send_failed' : 'declined', answer);
    return { kind: 'declined', counted: !uncounted, via };
  }
  const via = await sendAnswer(ev, deps, answer);
  // LINE側の障害（5xx）で返事が届かなかったときは数えず、会話の記憶にも残さない
  if (via === 'failed_server') {
    await refund(db, account, userId, date, free);
    await record('send_failed', answer);
    return { kind: 'error', via };
  }
  // 5xx以外で送れなかったとき（プッシュの失敗・通信エラー等。通信エラーは届いた可能性もある）は、回数の扱いは従来どおり（数える）で、記録は「送信失敗」にする
  if (via === 'failed') {
    await record('send_failed', answer);
    return { kind: 'send_failed', counted: !free, via };
  }
  await record('answered', answer);
  await db.prepare('INSERT INTO turns (account, user_id, jst_date, question, answer, free_continuation) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(account, userId, date, question, answer, free ? 1 : 0).run();
  return { kind: 'answered', counted: !free, via };
}

// 返信トークンが期限切れ・無効のときの400だけプッシュへ回す。通信エラー（届いている可能性あり）や5xxでは二重送信を避けてプッシュしない
function replyTokenExpired(r) {
  return r.status === 400 && /reply token/i.test(r.body || '');
}

// 返信が間に合うなら返信、間に合わなければプッシュ（通数に数えるので月の回数を記録する）
async function sendAnswer(ev, deps, answerText) {
  const { db, config, now = Date.now, log = console.log } = deps;
  if (now() - ev.timestamp < REPLY_DEADLINE_MS) {
    const r = await deps.reply(ev.replyToken, [text(answerText)]);
    if (r.ok) return 'reply';
    if (!replyTokenExpired(r)) {
      log(`[MembershipBot] 返信に失敗（プッシュはしない）: ${r.status} ${r.body}`);
      return r.status >= 500 ? 'failed_server' : 'failed';
    }
    log(`[MembershipBot] 返信トークンが切れていたのでプッシュで返す: ${r.status} ${r.body}`);
  }
  const p = await deps.push(ev.source.userId, [text(answerText)]);
  if (!p.ok) {
    log(`[MembershipBot] プッシュにも失敗（返事は届いていない）: ${p.status} ${p.body}`);
    return p.status >= 500 ? 'failed_server' : 'failed';
  }
  const month = jstDate(now()).slice(0, 7);
  // RETURNINGで足した後の値を同じ文で受け取るので、同時に足しても101は1回だけ出る
  const r = await db.prepare(
    `INSERT INTO push_count (account, jst_month, count) VALUES (?, ?, 1)
     ON CONFLICT(account, jst_month) DO UPDATE SET count = count + 1 RETURNING count`).bind(config.account, month).first();
  if (r.count === PUSH_ALERT_THRESHOLD + 1) log(`[BotAlert] ${config.account} のプッシュが今月${PUSH_ALERT_THRESHOLD}通を超えた（無料プランは月200通）`);
  return 'push';
}

// 外部ログ基盤（裏側）がログを取りに来る口。LINEのユーザーIDはそのまま渡さず、塩つきのハッシュにする（同じ人の質問はまとめられる）
// 取りこぼし防止: 処理中（pending）の行を飛び越えないよう、返すのは「最小の処理中の行より前」まで。
// 5分を過ぎても処理中の行は途中で落ちたものとして 'incomplete' にして書き出す（Queues の1件の処理は最悪でも約90秒で終わるため）。
// after_id は「そこまで受け取った」という確認として記録し、毎日の掃除はこの確認済みの行だけを消す（P-001）。
// Input & safety guards:
// - 確認位置は「bot が実際に渡した位置（served_id）」までしか進めない。渡していない id を after_id に送られても、まだ渡していない行は消えない
// - 処理中の行の判定と取り出しを1つの文にまとめる（間に新しい質問が入っても、処理中の行を飛び越えない）
export class ExportParamError extends Error {}

export function parseExportParams(searchParams) {
  const afterId = Number(searchParams.get('after_id') ?? 0);
  if (!Number.isSafeInteger(afterId) || afterId < 0) throw new ExportParamError('after_id must be a non-negative integer');
  const limit = Math.min(Math.max(Math.trunc(Number(searchParams.get('limit') ?? 500)) || 500, 1), 1000);
  return { afterId, limit };
}

// 合言葉の比較。eq は長さが同じ2つのバイト列を比べる関数（Workers では crypto.subtle.timingSafeEqual）
export function authorized(header, token, eq) {
  if (!token) return false;
  const a = new TextEncoder().encode(header || '');
  const b = new TextEncoder().encode(`Bearer ${token}`);
  return a.byteLength === b.byteLength && eq(a, b);
}

export async function exportLogs(db, { afterId = 0, limit = 500, salt }) {
  if (!Number.isSafeInteger(afterId) || afterId < 0) throw new ExportParamError('after_id must be a non-negative integer');
  limit = Math.min(Math.max(Math.trunc(limit) || 500, 1), 1000);
  await db.prepare(
    "UPDATE question_log SET outcome='incomplete' WHERE outcome='pending' AND created_at < datetime('now', '-5 minutes')").run();
  await db.prepare('INSERT OR IGNORE INTO export_ack (k, acked_id, served_id) VALUES (1, 0, 0)').run();
  const st = await db.prepare('SELECT acked_id, served_id FROM export_ack WHERE k=1').first();
  if (afterId > st.served_id) throw new ExportParamError(`after_id (${afterId}) is beyond what has been served (${st.served_id})`);
  await db.prepare('UPDATE export_ack SET acked_id = MAX(acked_id, ?) WHERE k=1').bind(afterId).run();
  const { results } = await db.prepare(
    `SELECT id, account, user_id, question, answer, outcome, created_at, researched, sources FROM question_log
     WHERE id > ?
       AND outcome <> 'pending'
       AND id < COALESCE((SELECT MIN(id) FROM question_log WHERE outcome='pending'), 9007199254740991)
     ORDER BY id LIMIT ?`)
    .bind(afterId, limit).all();
  if (results.length) {
    await db.prepare('UPDATE export_ack SET served_id = MAX(served_id, ?) WHERE k=1').bind(results[results.length - 1].id).run();
  }
  const rows = [];
  for (const r of results) {
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}:${r.user_id}`));
    const person = [...new Uint8Array(h)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
    rows.push({ id: r.id, account: r.account, person, question: r.question, answer: r.answer, outcome: r.outcome, created_at: r.created_at,
      researched: r.researched === 1, sources: r.sources ? r.sources.split('\n') : [] });
  }
  const latest = await db.prepare('SELECT MAX(id) m FROM question_log').first();
  // 取り込む側は next_after_id だけを記録し、rows が空になるまで繰り返す。latest_id_for_monitoring は遅れを見るためだけの値で、位置に使わない
  return { rows, next_after_id: rows.length ? rows[rows.length - 1].id : afterId, latest_id_for_monitoring: latest?.m ?? 0 };
}

// 毎日の掃除: 前日以前の会話の記憶、保存期間を過ぎた質問の記録（外部ログ基盤が取り込んだ後の一時置き場として持つ）、2日を過ぎた処理済みイベント
// 取り込みが止まっていたら、消さずに知らせる（取り込まれていない行は保存期間を過ぎても消さない）
export async function cleanup(db, nowMs, retentionDays = 90, log = console.log) {
  const today = jstDate(nowMs);
  await db.prepare('DELETE FROM turns WHERE jst_date < ?').bind(today).run();
  const ack = (await db.prepare('SELECT acked_id FROM export_ack WHERE k=1').first())?.acked_id ?? 0;
  await db.prepare("DELETE FROM question_log WHERE id <= ? AND created_at < datetime('now', ?)").bind(ack, `-${Number(retentionDays)} days`).run();
  const lag = await db.prepare("SELECT COUNT(*) c, MIN(created_at) oldest FROM question_log WHERE id > ? AND created_at < datetime('now', '-3 days')").bind(ack).first();
  if (lag.c > 0) log(`[BotAlert] 裏側の取り込みが止まっている: 3日以上取り込まれていない質問が${lag.c}件（最古 ${lag.oldest}）。消さずに残している`);
  await db.prepare("DELETE FROM processed_events WHERE created_at < datetime('now', '-2 days')").run();
  await db.prepare('DELETE FROM daily_usage WHERE jst_date < ?').bind(today).run();
}

// ---- 回答集 ----

// bot が答えるときに渡す分: 外したもの（rejected）を除き、補正済みを先に、新しい順
export async function answerBookForPrompt(db, limit = 100) {
  const { results } = await db.prepare(
    `SELECT topic, answer, sources, status FROM answer_book WHERE status <> 'rejected'
     ORDER BY CASE status WHEN 'corrected' THEN 0 ELSE 1 END, id DESC LIMIT ?`).bind(limit).all();
  return results;
}

// 補正する側が読む口。status を指定しなければ全部
export async function listAnswerBook(db, status) {
  const q = status
    ? db.prepare('SELECT * FROM answer_book WHERE status = ? ORDER BY id').bind(status)
    : db.prepare('SELECT * FROM answer_book ORDER BY id');
  return (await q.all()).results;
}

// 補正: 主題・答えを直して「補正済み」にする、または「外す」（rejected）。消さずに残す
export async function correctAnswer(db, id, { topic, answer, status }) {
  if (!Number.isSafeInteger(id) || id <= 0) throw new ExportParamError('id must be a positive integer');
  if (!['corrected', 'rejected', 'uncorrected'].includes(status)) throw new ExportParamError('status must be corrected / rejected / uncorrected');
  if (topic !== undefined && (typeof topic !== 'string' || !topic.trim())) throw new ExportParamError('topic must be a non-empty string');
  if (answer !== undefined && (typeof answer !== 'string' || !answer.trim())) throw new ExportParamError('answer must be a non-empty string');
  const r = await db.prepare(
    `UPDATE answer_book SET topic = COALESCE(?, topic), answer = COALESCE(?, answer), status = ?, updated_at = datetime('now')
     WHERE id = ? RETURNING *`).bind(topic?.trim() ?? null, answer?.trim() ?? null, status, id).first();
  if (!r) throw new ExportParamError(`answer_book id ${id} not found`);
  return r;
}
