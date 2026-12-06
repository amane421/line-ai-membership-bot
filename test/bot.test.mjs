// AI Membership Botの判断の試験。D1は node:sqlite、LINEとAnthropicは関数の差し替えで模擬し、外部へは送らない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleEvent, cleanup, jstDate, exportLogs, parseExportParams, authorized, ExportParamError } from '../src/bot.js';
import { verifySignature } from '../src/line.js';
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

const NOW = Date.UTC(2026, 9, 16, 3, 0, 0); // JST 2026-10-16 12:00

function setup({ ask, limit = 10, isPaid = false, now = () => NOW, replyOk = true, requireConsent = true } = {}) {
  const db = d1();
  const sent = { replies: [], pushes: [], asked: [], logs: [] };
  const deps = {
    db,
    config: { account: isPaid ? 'plan1' : 'free', isPaid, requireConsent, dailyLimit: limit, plansUrl: 'https://example.com/plans' },
    isMember: async () => true,
    claimCode: async () => 'ABCD-EF23',
    ask: async (messages) => { sent.asked.push(messages); return ask ? ask(messages) : { text: `答え${sent.asked.length}` }; },
    reply: async (token, msgs) => { sent.replies.push(msgs); return { ok: replyOk, status: replyOk ? 200 : 400, body: '' }; },
    push: async (to, msgs) => { sent.pushes.push(msgs); return { ok: true, status: 200 }; },
    now,
    log: (m) => sent.logs.push(m),
  };
  return { db, deps, sent };
}

let n = 0;
const ev = (type, extra = {}) => ({ type, webhookEventId: `e${++n}`, replyToken: 'rt', timestamp: NOW, source: { type: 'user', userId: 'U1' }, ...extra });
const msg = (t) => ev('message', { message: { type: 'text', text: t } });
const agree = (deps) => handleEvent(ev('postback', { postback: { data: 'consent=yes' } }), deps);

test('友だち追加で同意文とボタンを返す', async () => {
  const { deps, sent } = setup();
  const r = await handleEvent(ev('follow'), deps);
  assert.equal(r.kind, 'consent_prompt');
  assert.equal(sent.replies[0][0].text, T.CONSENT_TEXT);
  assert.equal(sent.replies[0][0].quickReply.items.length, 2);
});

test('同意前の質問は保存もAIへの送信もしない', async () => {
  const { db, deps, sent } = setup();
  const r = await handleEvent(msg('ChatGPTの使い方は？'), deps);
  assert.equal(r.kind, 'consent_required');
  assert.equal(sent.asked.length, 0);
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM question_log').get().c, 0);
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM turns').get().c, 0);
  assert.ok(sent.replies[0][0].quickReply);
});

test('「同意しない」の後も質問は受けない。同意の時刻と文の版を残す', async () => {
  const { db, deps, sent } = setup();
  await handleEvent(ev('postback', { postback: { data: 'consent=no' } }), deps);
  assert.equal((await handleEvent(msg('質問'), deps)).kind, 'consent_required');
  await agree(deps);
  const row = db.sq.prepare('SELECT status, text_version, decided_at FROM consents').get();
  assert.equal(row.status, 'agreed');
  assert.equal(row.text_version, T.CONSENT_VERSION);
  assert.ok(row.decided_at);
  assert.equal(sent.asked.length, 0);
});

test('無料は1日10回まで。11回目は上限の案内（値段は書かない）', async () => {
  const { deps, sent } = setup();
  await agree(deps);
  for (let i = 0; i < 10; i++) assert.equal((await handleEvent(msg(`質問${i}`), deps)).kind, 'answered');
  const r = await handleEvent(msg('11回目'), deps);
  assert.equal(r.kind, 'limit');
  assert.equal(sent.asked.length, 10);
  const last = sent.replies.at(-1)[0].text;
  assert.match(last, /今日の10回を使い切りました/);
  assert.doesNotMatch(last, /円/);
});

test('日付が変わると回数が戻る', async () => {
  let now = NOW;
  const { deps } = setup({ limit: 1, now: () => now });
  await agree(deps);
  assert.equal((await handleEvent(msg('a'), deps)).kind, 'answered');
  assert.equal((await handleEvent(msg('b'), deps)).kind, 'limit');
  now = NOW + 12 * 3600 * 1000; // JST 翌日0時
  assert.notEqual(jstDate(now), jstDate(NOW));
  const e = msg('c'); e.timestamp = now;
  assert.equal((await handleEvent(e, deps)).kind, 'answered');
});

test('数えないもの: 質問の例・残り回数・画像・AIのエラー・拒否', async () => {
  let mode = 'ok';
  const { deps, sent } = setup({ limit: 1, ask: () => { if (mode === 'err') throw new Error('timeout'); if (mode === 'refuse') return { refused: true }; return { text: 'ok' }; } });
  await agree(deps);
  assert.equal((await handleEvent(msg(T.KEYWORD_EXAMPLES), deps)).kind, 'examples');
  assert.equal((await handleEvent(msg(T.KEYWORD_REMAINING), deps)).kind, 'remaining');
  assert.match(sent.replies.at(-1)[0].text, /残りは1回/);
  assert.equal((await handleEvent(ev('message', { message: { type: 'image' } }), deps)).kind, 'text_only');
  mode = 'err';
  assert.equal((await handleEvent(msg('q'), deps)).kind, 'error');
  assert.equal(sent.replies.at(-1)[0].text, T.ERROR_REPLY);
  mode = 'refuse';
  assert.equal((await handleEvent(msg('q'), deps)).kind, 'refused');
  mode = 'ok';
  assert.equal((await handleEvent(msg('q'), deps)).kind, 'answered'); // ここまで1回も数えていない
  assert.equal((await handleEvent(msg('q'), deps)).kind, 'limit');
});

test('会話の記憶は直前3往復だけ送る', async () => {
  const { deps, sent } = setup();
  await agree(deps);
  for (let i = 1; i <= 5; i++) await handleEvent(msg(`質問${i}`), deps);
  const last = sent.asked.at(-1);
  assert.equal(last.length, 7); // 3往復＋今回の質問
  assert.equal(last[0].content, '質問2');
  assert.equal(last.at(-1).content, '質問5');
});

test('「続き」は直前の返事に続きがあるときだけ数えない。続きの連打では抜けない', async () => {
  const { deps } = setup({ limit: 1, ask: () => ({ text: '1つ目です。続きが必要なら『続き』と送ってください' }) });
  await agree(deps);
  assert.equal((await handleEvent(msg('手順を教えて'), deps)).counted, true);
  const r = await handleEvent(msg('続き'), deps);
  assert.equal(r.kind, 'answered');
  assert.equal(r.counted, false);
  assert.equal((await handleEvent(msg('続き'), deps)).kind, 'limit');
});

test('LINEの再送で同じイベントを二度処理しない', async () => {
  const { deps, sent } = setup();
  await agree(deps);
  const e = msg('q');
  await handleEvent(e, deps);
  assert.equal((await handleEvent(e, deps)).kind, 'duplicate');
  assert.equal(sent.asked.length, 1);
});

test('返信が間に合わないときはプッシュで返し、月の回数を数える', async () => {
  const { db, deps, sent } = setup({ now: () => NOW + 60 * 1000 });
  await agree(deps);
  const r = await handleEvent(msg('q'), deps);
  assert.equal(r.via, 'push');
  assert.equal(sent.pushes.length, 1);
  assert.equal(db.sq.prepare('SELECT count FROM push_count').get().count, 1);
});

test('グループからの発言には反応しない', async () => {
  const { deps, sent } = setup();
  const r = await handleEvent({ ...msg('q'), source: { type: 'group', groupId: 'G', userId: 'U1' } }, deps);
  assert.equal(r.kind, 'ignored');
  assert.equal(sent.replies.length, 0);
});

test('掃除: 前日の会話の記憶を消し、今日の分は残す', async () => {
  const { db, deps } = setup();
  await agree(deps);
  await handleEvent(msg('今日'), deps);
  db.sq.prepare("INSERT INTO turns (account,user_id,jst_date,question,answer) VALUES ('free','U1','2026-10-15','昨日','a')").run();
  await cleanup(db, NOW);
  const rows = db.sq.prepare('SELECT question FROM turns').all().map((r) => r.question);
  assert.deepEqual(rows, ['今日']);
});

test('署名検証: 正しい署名だけ通す', async () => {
  const secret = 's3cret';
  const body = '{"events":[]}';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))));
  assert.equal(await verifySignature(secret, body, sig), true);
  assert.equal(await verifySignature(secret, body + ' ', sig), false);
  assert.equal(await verifySignature(secret, body, null), false);
});

// ---- Edge-case & security regression tests ----

test('「答えない範囲」で断った返事は数えず、会話の記憶にも残さない', async () => {
  let declined = true;
  const { db, deps, sent } = setup({ limit: 1, ask: () => ({ text: 'botでは受けられません', declined }) });
  await agree(deps);
  const r = await handleEvent(msg('値引きして'), deps);
  assert.equal(r.kind, 'declined');
  assert.equal(sent.replies.at(-1)[0].text, 'botでは受けられません');
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM turns').get().c, 0);
  declined = false;
  assert.equal((await handleEvent(msg('普通の質問'), deps)).kind, 'answered');
  assert.equal((await handleEvent(msg('もう1つ'), deps)).kind, 'limit');
});

test('同時に届いても上限を超えない', async () => {
  const { deps, sent } = setup({ limit: 3 });
  await agree(deps);
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => handleEvent(msg(`q${i}`), deps)));
  assert.equal(rs.filter((r) => r.kind === 'answered').length, 3);
  assert.equal(sent.asked.length, 3);
});

test('「続き」を同時に連打しても、数えないのは1つだけ', async () => {
  const { deps } = setup({ limit: 10, ask: () => ({ text: '続きが必要なら『続き』と送ってください' }) });
  await agree(deps);
  await handleEvent(msg('手順を教えて'), deps);
  const rs = await Promise.all(Array.from({ length: 5 }, () => handleEvent(msg('続き'), deps)));
  assert.equal(rs.filter((r) => r.counted === false).length, 1);
  assert.equal(rs.filter((r) => r.counted === true).length, 4);
});

test('返信が5xx・通信エラーで失敗したときはプッシュしない。返信トークン切れの400だけプッシュする', async () => {
  for (const [status, body, pushed] of [[500, 'err', 0], [0, 'TimeoutError', 0], [400, '{"message":"Invalid reply token"}', 1]]) {
    const { deps, sent } = setup();
    await agree(deps);
    deps.reply = async () => ({ ok: false, status, body });
    await handleEvent(msg('q'), deps);
    assert.equal(sent.pushes.length, pushed, `status ${status}`);
  }
});

test('プッシュが失敗したら月の通数に数えない', async () => {
  const { db, deps } = setup({ now: () => NOW + 60 * 1000 });
  deps.push = async () => ({ ok: false, status: 429, body: 'monthly limit' });
  await agree(deps);
  const r = await handleEvent(msg('q'), deps);
  assert.equal(r.via, 'failed');
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM push_count').get().c, 0);
});

test('月101通目のプッシュで1回だけ知らせる', async () => {
  const { db, deps, sent } = setup({ now: () => NOW + 60 * 1000 });
  await agree(deps);
  db.sq.prepare("INSERT INTO push_count (account,jst_month,count) VALUES ('free','2026-10',100)").run();
  await handleEvent(msg('a'), deps);
  await handleEvent(msg('b'), deps);
  assert.equal(sent.logs.filter((l) => l.includes('[BotAlert]')).length, 1);
});

test('説明ページのURLが無いうちは、上限の案内から有料の案内を外す', () => {
  assert.doesNotMatch(T.FREE_LIMIT_REACHED(10, '未作成'), /プラン/);
  assert.match(T.FREE_LIMIT_REACHED(10, 'https://example.com/p'), /プランもあります（https:\/\/example.com\/p）/);
});

test('同意文の版が変わったら、同意を取り直す', async () => {
  const { db, deps, sent } = setup();
  await agree(deps);
  db.sq.prepare("UPDATE consents SET text_version='old'").run();
  assert.equal((await handleEvent(msg('q'), deps)).kind, 'consent_required');
  assert.equal(sent.asked.length, 0);
});

test('「断った」と申告させ続けても、数えない断りは1日の上限の数まで', async () => {
  const { deps } = setup({ limit: 2, ask: () => ({ text: '一般的には…専門家に確認してください', declined: true }) });
  await agree(deps);
  const rs = [];
  for (let i = 0; i < 5; i++) rs.push(await handleEvent(msg(`税金の質問${i}`), deps));
  assert.deepEqual(rs.map((r) => r.kind), ['declined', 'declined', 'declined', 'declined', 'limit']);
  assert.deepEqual(rs.slice(0, 4).map((r) => r.counted), [false, false, true, true]);
});

test('LINE側の障害（5xx）で返事が届かなかったときは数えない', async () => {
  const { db, deps } = setup({ limit: 1 });
  await agree(deps);
  deps.reply = async () => ({ ok: false, status: 503, body: 'unavailable' });
  assert.equal((await handleEvent(msg('q'), deps)).kind, 'error');
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM turns').get().c, 0);
  deps.reply = async () => ({ ok: true, status: 200, body: '' });
  assert.equal((await handleEvent(msg('q2'), deps)).kind, 'answered');
});

test('同意後の質問は、上限を超えたものも含めて答えと結果つきで全部記録する', async () => {
  const { db, deps } = setup({ limit: 1, ask: () => ({ text: '答えです' }) });
  await agree(deps);
  await handleEvent(msg('1つ目'), deps);
  await handleEvent(msg('2つ目（上限超え）'), deps);
  await handleEvent(msg(T.KEYWORD_EXAMPLES), deps); // ボタンの決まった言葉は記録しない
  const rows = db.sq.prepare('SELECT question, answer, outcome FROM question_log ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { question: '1つ目', answer: '答えです', outcome: 'answered' },
    { question: '2つ目（上限超え）', answer: null, outcome: 'limit' },
  ]);
});

test('ログの書き出し: LINEのIDは出さず、同じ人は同じ記号にまとまる。未確定の行は出さない', async () => {
  const { db, deps } = setup();
  await agree(deps);
  await handleEvent(msg('a'), deps);
  await handleEvent(msg('b'), deps);
  db.sq.prepare("INSERT INTO question_log (account,user_id,question) VALUES ('free','U2','処理中')").run();
  const { rows } = await exportLogs(db, { afterId: 0, salt: 's' });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].person, rows[1].person);
  assert.equal(JSON.stringify(rows).includes('U1'), false);
  assert.equal((await exportLogs(db, { afterId: rows[0].id, salt: 's' })).rows.length, 1);
});

test('ログの書き出し: 処理中の行の後ろに確定済みの行があっても、処理中の行を飛び越えない', async () => {
  const { db, deps } = setup();
  await agree(deps);
  db.sq.prepare("INSERT INTO question_log (account,user_id,question) VALUES ('free','U2','処理中')").run();
  await handleEvent(msg('後から確定'), deps);
  let r = await exportLogs(db, { afterId: 0, salt: 's' });
  assert.equal(r.rows.length, 0);
  assert.equal(r.next_after_id, 0);
  // 処理中の行が確定すれば、両方が順に出る
  db.sq.prepare("UPDATE question_log SET outcome='answered' WHERE question='処理中'").run();
  r = await exportLogs(db, { afterId: 0, salt: 's' });
  assert.deepEqual(r.rows.map((x) => x.question), ['処理中', '後から確定']);
  // 5分を過ぎても処理中の行は incomplete として出る
  db.sq.prepare("INSERT INTO question_log (account,user_id,question,created_at) VALUES ('free','U3','落ちた', datetime('now','-10 minutes'))").run();
  r = await exportLogs(db, { afterId: r.next_after_id, salt: 's' });
  assert.equal(r.rows[0].outcome, 'incomplete');
});

test('毎日の掃除: 取り込まれていない質問は保存期間を過ぎても消さず、止まっていることを知らせる', async () => {
  const { db } = setup();
  const logs = [];
  db.sq.prepare("INSERT INTO question_log (account,user_id,question,outcome,created_at) VALUES ('free','U1','古い1','answered',datetime('now','-100 days'))").run();
  db.sq.prepare("INSERT INTO question_log (account,user_id,question,outcome,created_at) VALUES ('free','U1','古い2','answered',datetime('now','-100 days'))").run();
  await cleanup(db, NOW, 90, (m) => logs.push(m));
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM question_log').get().c, 2);
  assert.equal(logs.filter((l) => l.includes('取り込みが止まっている')).length, 1);
  await exportLogs(db, { afterId: 0, salt: 's' }); // 2件を渡す
  await exportLogs(db, { afterId: 1, salt: 's' }); // 1件目までを受け取ったと確認
  await cleanup(db, NOW, 90, () => {});
  assert.deepEqual(db.sq.prepare('SELECT question FROM question_log').all().map((r) => r.question), ['古い2']);
});

test('同意ボタンを切った設定（既定）: 友だち追加に何も返さず、最初の質問からすぐ答えて記録する', async () => {
  const { db, deps, sent } = setup({ requireConsent: false, limit: 3 });
  assert.equal((await handleEvent(ev('follow'), deps)).kind, 'ignored');
  assert.equal(sent.replies.length, 0);
  assert.equal((await handleEvent(msg('いきなり質問'), deps)).kind, 'answered');
  assert.equal(db.sq.prepare("SELECT outcome FROM question_log WHERE question='いきなり質問'").get().outcome, 'answered');
});

test('有料プランは安全上限で止め、値段の案内は出さない', async () => {
  const { deps, sent } = setup({ isPaid: true, limit: 2 });
  await agree(deps);
  await handleEvent(msg('a'), deps);
  await handleEvent(msg('b'), deps);
  assert.equal((await handleEvent(msg('c'), deps)).kind, 'limit');
  assert.equal(sent.replies.at(-1)[0].text, T.PAID_SAFETY_LIMIT);
});

// ---- Additional regression tests ----

test('確認位置は bot が渡した位置までしか進まない。渡していない id を送られたら断り、行も消えない（所見1）', async () => {
  const { db } = setup();
  db.sq.prepare("INSERT INTO question_log (account,user_id,question,outcome,created_at) VALUES ('free','U1','古い1','answered',datetime('now','-100 days'))").run();
  db.sq.prepare("INSERT INTO question_log (account,user_id,question,outcome,created_at) VALUES ('free','U1','古い2','answered',datetime('now','-100 days'))").run();
  await assert.rejects(exportLogs(db, { afterId: 2, salt: 's' }), ExportParamError);
  assert.equal(db.sq.prepare('SELECT acked_id FROM export_ack').get().acked_id, 0);
  await cleanup(db, NOW, 90, () => {});
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM question_log').get().c, 2);
  // 1件だけ渡した後に「2まで受け取った」と言われても断る
  const r = await exportLogs(db, { afterId: 0, limit: 1, salt: 's' });
  assert.equal(r.next_after_id, 1);
  await assert.rejects(exportLogs(db, { afterId: 2, salt: 's' }), ExportParamError);
  assert.equal('latest_id' in r, false);
  assert.equal(r.latest_id_for_monitoring, 2);
});

test('処理中の行より後ろは、間に何が確定しても渡さない（所見2・1つの文で判定）', async () => {
  const { db } = setup();
  db.sq.prepare("INSERT INTO question_log (account,user_id,question,outcome) VALUES ('free','U1','確定1','answered')").run();
  db.sq.prepare("INSERT INTO question_log (account,user_id,question) VALUES ('free','U1','処理中')").run();
  db.sq.prepare("INSERT INTO question_log (account,user_id,question,outcome) VALUES ('free','U1','確定3','answered')").run();
  const r = await exportLogs(db, { afterId: 0, salt: 's' });
  assert.deepEqual(r.rows.map((x) => x.question), ['確定1']);
  assert.equal(db.sq.prepare('SELECT served_id FROM export_ack').get().served_id, 1);
});

test('返事を作ったがLINEへ送れなかったときは send_failed と記録し、会話の記憶に残さない（所見3）', async () => {
  // 5xx以外の失敗（例: 403）
  let s = setup({ requireConsent: false });
  s.deps.reply = async () => ({ ok: false, status: 403, body: 'forbidden' });
  let r = await handleEvent(msg('質問'), s.deps);
  assert.equal(r.kind, 'send_failed');
  assert.equal(s.db.sq.prepare('SELECT outcome FROM question_log').get().outcome, 'send_failed');
  assert.equal(s.db.sq.prepare('SELECT COUNT(*) c FROM turns').get().c, 0);
  // 5xx は数えずに戻す
  s = setup({ requireConsent: false });
  s.deps.reply = async () => ({ ok: false, status: 500, body: '' });
  r = await handleEvent(msg('質問'), s.deps);
  assert.equal(r.kind, 'error');
  assert.equal(s.db.sq.prepare('SELECT outcome FROM question_log').get().outcome, 'send_failed');
  assert.equal(s.db.sq.prepare('SELECT count FROM daily_usage').get().count, 0);
  // 断りの返事でも同じ
  s = setup({ requireConsent: false, ask: () => ({ text: '専門家へ', declined: true }) });
  s.deps.reply = async () => ({ ok: false, status: 403, body: '' });
  await handleEvent(msg('税金は？'), s.deps);
  assert.equal(s.db.sq.prepare('SELECT outcome FROM question_log').get().outcome, 'send_failed');
});

test('同意ボタンを切っているときは、古いトークに残った同意ボタンにも反応しない（所見6）', async () => {
  const { db, deps, sent } = setup({ requireConsent: false });
  assert.equal((await agree(deps)).kind, 'ignored');
  assert.equal(sent.replies.length, 0);
  assert.equal(db.sq.prepare('SELECT COUNT(*) c FROM consents').get().c, 0);
});

test('書き出しの入力の確認: after_id は0以上の整数だけ、limit は1〜1000に収める（所見5）', () => {
  const p = (q) => parseExportParams(new URLSearchParams(q));
  assert.deepEqual(p(''), { afterId: 0, limit: 500 });
  assert.deepEqual(p('after_id=5&limit=0'), { afterId: 5, limit: 500 });
  assert.deepEqual(p('limit=-3'), { afterId: 0, limit: 1 });
  assert.deepEqual(p('limit=99999'), { afterId: 0, limit: 1000 });
  assert.deepEqual(p('limit=2.7'), { afterId: 0, limit: 2 });
  for (const bad of ['after_id=-1', 'after_id=1.5', 'after_id=abc', 'after_id=1e300']) assert.throws(() => p(bad), ExportParamError, bad);
});

test('合言葉の比較: 一致だけ通し、長さ違い・合言葉なし・ヘッダなしは通さない（所見4）', () => {
  const eq = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  assert.equal(authorized('Bearer abc', 'abc', eq), true);
  assert.equal(authorized('Bearer abd', 'abc', eq), false);
  assert.equal(authorized('Bearer abcd', 'abc', eq), false);
  assert.equal(authorized(null, 'abc', eq), false);
  assert.equal(authorized('Bearer ', '', eq), false);
});

test('LINE側の障害（5xx）で届かなかったら、数える側の断りもプッシュ経由の答えも数えない', async () => {
  // 数えない断りを使い切った日（上限1）に、断りの返事が5xxで届かない
  let s = setup({ requireConsent: false, limit: 1, ask: () => ({ text: '専門家へ', declined: true }) });
  await handleEvent(msg('1回目の断り'), s.deps); // 数えない断り（1日の上限と同じ1回まで）
  s.deps.reply = async () => ({ ok: false, status: 502, body: '' });
  const r = await handleEvent(msg('2回目の断り'), s.deps);
  assert.equal(r.counted, true);
  assert.equal(s.db.sq.prepare('SELECT count FROM daily_usage').get().count, 0);
  // 返信が間に合わずプッシュに回し、プッシュが5xx
  s = setup({ requireConsent: false, now: () => NOW + 60_000 });
  s.deps.push = async () => ({ ok: false, status: 503, body: '' });
  assert.equal((await handleEvent(msg('遅れた質問'), s.deps)).kind, 'error');
  assert.equal(s.db.sq.prepare('SELECT count FROM daily_usage').get().count, 0);
  assert.equal(s.db.sq.prepare('SELECT outcome FROM question_log').get().outcome, 'send_failed');
});
