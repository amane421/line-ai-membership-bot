// 有料の段の登録。D1 は引数で受け取る（試験で差し替えるため）。
// 段は plan1〜plan3。

export const PAID_PLANS = ['plan1', 'plan2', 'plan3'];
// Stripe の契約の状態のうち、答える状態。past_due（引き落としの再試行中）は Stripe が諦めて unpaid・canceled になるまで使える
// （Stripe の設定で「再試行がすべて失敗したら」を解約か未払いにしておくこと・README）。
// trialing（無料の試用期間）は入れない。試用期間は付けない前提で、付けると支払いなしで使えてしまうため
const ACTIVE = ['active', 'past_due'];
const ACTIVE_SQL = `status IN (${ACTIVE.map((s) => `'${s}'`).join(',')})`;
const LINE_USER_ID = /^U[0-9a-f]{32}$/;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 読み違えやすい 0/O・1/I を除く
const ENDED = ['canceled', 'incomplete_expired']; // Stripe で終わった契約（もう戻らない）
const GRANTED_BY = 'members'; // 管理画面から作った0円の契約の印（Stripe の契約の metadata.granted_by）

export class MemberError extends Error {}

export const isLineUserId = (s) => typeof s === 'string' && LINE_USER_ID.test(s);

export async function isMember(db, userId, plan) {
  return !!(await db.prepare(`SELECT 1 FROM memberships WHERE user_id=? AND plan=? AND ${ACTIVE_SQL} LIMIT 1`).bind(userId, plan).first());
}

// Stripe で有効な契約（段を移るときは新しい契約を作らず、Stripe のお客さまページで今の契約の段を替える）
export async function activeStripeMembership(db, userId) {
  return db.prepare(`SELECT * FROM memberships WHERE user_id=? AND source='stripe' AND ${ACTIVE_SQL} ORDER BY updated_at DESC LIMIT 1`).bind(userId).first();
}

// その人の Stripe の顧客ID
export async function stripeCustomerOf(db, userId) {
  return (await db.prepare(
    `SELECT customer_id FROM memberships WHERE user_id=? AND source='stripe' AND customer_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1`)
    .bind(userId).first())?.customer_id ?? null;
}

// その人がいま使える段
export async function activePlansOf(db, userId) {
  const { results } = await db.prepare(`SELECT DISTINCT plan FROM memberships WHERE user_id=? AND ${ACTIVE_SQL} ORDER BY plan`).bind(userId).all();
  return results.map((r) => r.plan);
}

/**
 * Stripe から取り直した契約（subscription）を1つ反映する。
 * 通知は届く順も同じ秒の中の順も保証されないので、通知の中身ではなく、その時点で Stripe から取り直した今の状態で上書きする。
 * 段は価格IDから決める。価格IDが設定に無いとき（値段を差し替えた後の旧価格・お客さまページで選べてしまった別の価格）は、
 * 使えない状態 unknown_price にして知らせる。
 * live は使っている鍵が本番か。試験の契約を本番で、本番の契約を試験で反映しない。
 * LINEのIDは最初に登録したものから変えない。返り値は記録用の短い説明。
 */
// 管理画面から作った0円の契約が、作ったときのままか。お客さまページの設定しだいで「解約をやめる」（cancel_at が消える）ができても、
// 無料で無期限にならないようにする。0円の価格は段をまたいで1つなので、段は metadata.plan で決める
// （metadata は運営の鍵とダッシュボードでしか書き換えられず、お客さんからは変えられない）
function isValidGrant(sub) {
  const m = sub?.metadata || {};
  return m.granted_by === GRANTED_BY && PAID_PLANS.includes(m.plan)
    && Number.isFinite(sub.cancel_at) && /^\d+$/.test(String(m.grant_until ?? '')) && sub.cancel_at <= Number(m.grant_until);
}

export async function applySubscription(db, sub, priceToPlan, { live = false, log = console.log, zeroPrices = [] } = {}) {
  const userId = sub?.metadata?.line_user_id;
  if (!isLineUserId(userId) || typeof sub?.id !== 'string') return 'skip: not an line-ai-membership-bot subscription';
  if (sub.livemode !== live) return `skip: livemode ${sub.livemode} (key is ${live ? 'live' : 'test'})`;
  const items = sub.items?.data || [];
  const existing = await db.prepare('SELECT plan, user_id FROM memberships WHERE id=?').bind(sub.id).first();
  let status = String(sub.status || '');
  // 1つの契約に段は1つ（Checkout で1品だけ作る）。0円の価格は、管理画面から作った契約（granted_by）のときだけ段に結びつける
  // （払っている人がお客さまページで0円の価格に替えても、使えるままにしない。metadata はお客さんからは書き換えられない）
  const priceId = items.length === 1 ? items[0]?.price?.id : undefined;
  let plan = priceToPlan[priceId] ?? (zeroPrices.includes(priceId) && isValidGrant(sub) ? sub.metadata.plan : undefined);
  // 終わった契約は段を問わず終わったと書く
  if (!plan && existing && ENDED.includes(status)) plan = existing.plan;
  if (!plan) {
    log(`[BotAlert] Stripe の契約 ${sub.id} の価格が段の設定に無い（${items.map((i) => i?.price?.id).join(',')}）。${existing ? '使えない状態にした。旧価格なら設定 STRIPE_PRICE_PLANn にカンマ区切りで足してデプロイし、Stripe のダッシュボードでこの契約の通知を送り直すと戻る' : '登録の無い契約なので反映しなかった'}`);
    if (!existing) return 'skip: unknown price';
    plan = existing.plan;
    status = 'unknown_price';
  }
  const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id ?? null;
  await db.prepare(
    `INSERT INTO memberships (id, user_id, plan, source, status, customer_id) VALUES (?, ?, ?, 'stripe', ?, ?)
     ON CONFLICT(id) DO UPDATE SET plan=excluded.plan, status=excluded.status,
       customer_id=COALESCE(excluded.customer_id, memberships.customer_id), updated_at=datetime('now')
     WHERE memberships.status NOT IN ('canceled','incomplete_expired')`)
    .bind(sub.id, userId, plan, status, customerId).run();
  // ↑ Stripe で終わった契約は戻らない。取り直しが同時に走って古い active が後から書き込まれても、終わった行は戻さない
  if (ACTIVE.includes(status)) {
    // 同じ人に有効な登録がほかにもあるとき（二重の契約・手入力の人が Stripe でも払った）は、返金や解約を人が判断できるよう知らせる
    const { results } = await db.prepare(`SELECT id, plan, source FROM memberships WHERE user_id=? AND id<>? AND ${ACTIVE_SQL}`)
      .bind(existing?.user_id ?? userId, sub.id).all();
    if (results.length) {
      const others = results.map((r) => (r.source === 'manual' ? `手入力（${r.plan}）` : `${r.id}（${r.plan}）`)).join('・');
      log(`[BotAlert] 同じ人に有効な登録が複数ある: ${sub.id}（${plan}）と ${others}。二重の請求でないか・手入力の行を外すか確かめる`);
    }
  }
  return `${status} ${plan}`;
}

// 決済完了の画面から呼ぶ（通知が遅れても、決済した人がすぐ使えるように）。session は subscription を展開して取り直したもの
export async function registerFromCheckout(db, session, priceToPlan, opts = {}) {
  if (session?.mode !== 'subscription' || session.status !== 'complete' || !session.subscription || typeof session.subscription !== 'object') return null;
  const r = await applySubscription(db, session.subscription, priceToPlan, opts);
  if (r.startsWith('skip')) return null;
  const row = await db.prepare(`SELECT user_id, plan FROM memberships WHERE id=? AND ${ACTIVE_SQL}`).bind(session.subscription.id).first();
  return row ? { userId: row.user_id, plan: row.plan } : null;
}

/**
 * Stripe の通知1件を反映する（署名は呼び出し側で確かめ済み）。通知は「この契約を見直せ」のきっかけとしてだけ使い、
 * 中身は fetchSubscription(id) で Stripe から取り直す。取り直しに失敗したら例外のまま返す（呼び出し側が500を返し、Stripe が再送する）。
 */
export async function handleStripeEvent(db, event, { priceToPlan, zeroPrices = [], fetchSubscription, live = false, log = console.log }) {
  const obj = event?.data?.object || {};
  if (event?.livemode !== live) return `skip: livemode ${event?.livemode} (key is ${live ? 'live' : 'test'})`;
  let id = null;
  if (event.type === 'checkout.session.completed') {
    if (obj.mode !== 'subscription' || typeof obj.subscription !== 'string') return 'skip: not a subscription checkout';
    id = obj.subscription;
  } else if (['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'].includes(event.type)) {
    // ほかの用途の契約まで Stripe に問い合わせないよう、通知の metadata で先にふるい分ける（反映するのは取り直した中身）
    if (!isLineUserId(obj.metadata?.line_user_id) || typeof obj.id !== 'string') return 'skip: not an line-ai-membership-bot subscription';
    id = obj.id;
  } else {
    return 'skip: event type';
  }
  if (!/^sub_[A-Za-z0-9]+$/.test(id)) return 'skip: bad subscription id';
  return applySubscription(db, await fetchSubscription(id), priceToPlan, { live, log, zeroPrices });
}

// ---- 受付番号（外部販売チャネル で買った人を運営が登録するため） ----

function newCode() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  const s = [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

// 同じ人・同じ公式LINEには同じ番号を返す
export async function claimCodeFor(db, userId, account) {
  for (let i = 0; i < 5; i++) {
    const got = await db.prepare('SELECT code FROM claim_codes WHERE user_id=? AND account=?').bind(userId, account).first();
    if (got) return got.code;
    await db.prepare('INSERT OR IGNORE INTO claim_codes (code, user_id, account) VALUES (?, ?, ?)').bind(newCode(), userId, account).run();
  }
  throw new Error('受付番号を作れなかった');
}

// ---- 運営の管理画面（手入力の登録・解除） ----

// 一覧。LINEのIDは末尾6文字だけ返す。「外す」ボタンが送り返す key は行の番号（rowid）で、LINEのIDを含めない。
// 手入力の行を先に出す
export async function listMembers(db) {
  const { results } = await db.prepare(
    `SELECT rowid AS rid, user_id, plan, source, status, note, created_at, updated_at FROM memberships
     ORDER BY source='manual' DESC, updated_at DESC LIMIT 2000`).all();
  return results.map((r) => ({
    key: r.rid, person: `…${r.user_id.slice(-6)}`, plan: r.plan, source: r.source,
    active: ACTIVE.includes(r.status), status: r.status, note: r.note, created_at: r.created_at, updated_at: r.updated_at,
  }));
}

// 受付番号から、その人（LINEのID）と、番号を受け取った公式LINEの段を引く
async function claimByCode(db, code) {
  if (typeof code !== 'string' || !/^[A-Z2-9]{4}-?[A-Z2-9]{4}$/.test(code.trim().toUpperCase())) throw new MemberError('受付番号の形が違います（例: ABCD-EF23）');
  let c = code.trim().toUpperCase();
  if (!c.includes('-')) c = `${c.slice(0, 4)}-${c.slice(4)}`;
  const claim = await db.prepare('SELECT user_id, account FROM claim_codes WHERE code=?').bind(c).first();
  if (!claim) throw new MemberError('その受付番号は見つかりません');
  return { ...claim, code: c };
}

// 受付番号で手入力の登録をする。段を省くと、その人が番号を受け取った公式LINEの段。
// Stripe を通さないので動画サイトには伝わらない。ふだんは下の grantViaStripe を使う（こちらは Stripe が使えないときの予備）
export async function registerManual(db, { code, plan, note }) {
  const claim = await claimByCode(db, code);
  const p = plan || claim.account;
  if (!PAID_PLANS.includes(p)) throw new MemberError('段の指定が違います');
  if (note !== undefined && (typeof note !== 'string' || note.length > 200)) throw new MemberError('メモは200字まで');
  const id = `manual:${claim.user_id}`;
  await db.prepare(
    `INSERT INTO memberships (id, user_id, plan, source, status, note) VALUES (?, ?, ?, 'manual', 'active', ?)
     ON CONFLICT(id) DO UPDATE SET plan=excluded.plan, status='active', note=COALESCE(excluded.note, memberships.note), updated_at=datetime('now')`)
    .bind(id, claim.user_id, p, note?.trim() || null).run();
  return { plan: p, person: `…${claim.user_id.slice(-6)}` };
}

const EMAIL = /^[^\s@<>"'(),;:\\]{1,64}@[A-Za-z0-9.-]{1,189}\.[A-Za-z]{2,24}$/;
const MAX_GRANT_DAYS = 3 * 366; // 終わりの日は3年先まで（打ち間違いで無期限に近い契約を作らない）

async function sha256hex(s) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Grant a time-limited $0 Stripe subscription for external-channel customers (keeps Stripe as the single source of truth).
 * 動画サイトはメールで、bot は LINEのIDで、同じ契約を引けるようにする）。
 * 運営が扱うのは受付番号だけで、LINEのIDは画面に出さない。終わりの日（日本時間）が終わると Stripe が契約を終え、その通知で外れる。
 * stripe(method, path, params, opts) は鍵を入れた stripeApi。作った契約はすぐ登録に反映する（通知を待たずに使えるように）。
 */
export async function grantViaStripe(db, { email, code, plan, end_date: endDate, note }, { stripe, priceToPlan, zeroPrices = [], live = false, log = console.log, now = Date.now() }) {
  const mail = typeof email === 'string' ? email.trim() : '';
  if (mail.length > 254 || !EMAIL.test(mail)) throw new MemberError('メールアドレスの形が違います');
  const claim = await claimByCode(db, code);
  // 段は必ず選ぶ
  const p = plan;
  if (!PAID_PLANS.includes(p)) throw new MemberError('段を選んでください');
  const zeroPrice = zeroPrices[0];
  if (!zeroPrice) throw new MemberError('0円の価格が設定にありません（STRIPE_ZERO_PRICE）');
  const d = typeof endDate === 'string' ? endDate.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  if (!d || new Date(Date.UTC(+d[1], +d[2] - 1, +d[3])).toISOString().slice(0, 10) !== endDate) throw new MemberError('終わりの日の形が違います（例: 2027-10-31）');
  const cancelAt = Date.UTC(+d[1], +d[2] - 1, +d[3], 15) / 1000; // その日の日本時間24時（UTC 15時）
  if (cancelAt <= now / 1000 + 3600) throw new MemberError('終わりの日が過ぎています');
  if (cancelAt > now / 1000 + MAX_GRANT_DAYS * 86400) throw new MemberError('終わりの日は3年先までにしてください');
  if (note !== undefined && (typeof note !== 'string' || note.length > 200)) throw new MemberError('メモは200字まで');
  // 二重の登録をしない（手入力の行なら先に外す。Stripe の契約の変更・解約は Stripe で行う）
  const { results: activeRows } = await db.prepare(`SELECT plan, source, note FROM memberships WHERE user_id=? AND ${ACTIVE_SQL}`).bind(claim.user_id).all();
  if (activeRows.some((r) => String(r.note || '').startsWith('0円・'))) throw new MemberError('この方は0円の契約ですでに登録済みです（一覧で確かめてください）');
  if (activeRows.length) throw new MemberError(`この方にはすでに有効な登録があります（${activeRows.map((r) => r.plan).join('・')}）。一覧で経路が Stripe なら登録は済んでいます。手入力の行なら先に外してください。Stripe の契約の変更・解約は Stripe のダッシュボードで行います`);

  // 0円の価格が本当に0円で使える価格か
  const price = await stripe('GET', `/prices/${encodeURIComponent(zeroPrice)}`);
  if (price?.unit_amount !== 0 || price?.active !== true || !price?.recurring || price?.livemode !== live) {
    throw new MemberError('設定 STRIPE_ZERO_PRICE の価格が、使える0円の月額の価格ではありません。Stripe の価格を確かめてください');
  }

  // 顧客は1人1つに寄せる。D1 に無ければ Stripe でメールから同じ人（metadata.line_user_id）の顧客を探す。
  // 前に Stripe で払ったことがある人は同じ顧客を使い、メールが違えば止める（動画サイトはメールで引くため）
  const lower = mail.toLowerCase();
  let customer = await stripeCustomerOf(db, claim.user_id);
  if (customer) {
    const c = await stripe('GET', `/customers/${encodeURIComponent(customer)}`);
    if (c?.deleted) customer = null;
    else if (String(c?.email || '').toLowerCase() !== lower) {
      throw new MemberError(`この方の Stripe の顧客には別のメール（${maskEmail(c?.email)}）が入っています。そのメールで登録するか、Stripe のダッシュボードで顧客のメールを直してから登録してください`);
    }
  }
  if (!customer) {
    const found = await stripe('GET', `/customers?email=${encodeURIComponent(lower)}&limit=20`);
    customer = (found?.data || []).find((c) => !c.deleted && c.metadata?.line_user_id === claim.user_id)?.id ?? null;
  }
  // 押し直しの重なりを防ぐ鍵。送る中身と10分の区切りから作る
  const bucket = Math.floor(now / 600000);
  if (!customer) {
    const params = { email: lower, metadata: { line_user_id: claim.user_id } };
    const c = await stripe('POST', '/customers', params, { idempotencyKey: `bot-grant-cus-${await sha256hex(JSON.stringify([params, bucket]))}` });
    customer = c?.id;
    log(`[MembershipBot] 0円の登録のため Stripe の顧客 ${customer} を作った（${`…${claim.user_id.slice(-6)}`}）`);
  }
  if (typeof customer !== 'string' || !/^cus_[A-Za-z0-9]+$/.test(customer)) throw new Error('Stripe: no customer id');

  // Stripe 側に、この人の終わっていない契約があれば作らない（前の押し直しで作れていた0円の契約はそれを使う。通知の遅れの間の二重も防ぐ）
  const subs = await stripe('GET', `/subscriptions?customer=${encodeURIComponent(customer)}&status=all&limit=20`);
  const open = (subs?.data || []).filter((s) => !ENDED.includes(s.status));
  const prev = open.find((s) => s.metadata?.granted_by === GRANTED_BY && s.metadata?.line_user_id === claim.user_id);
  // 前に作れていた契約が今回の入力と違えば止める
  if (prev && (prev.metadata?.plan !== p || prev.cancel_at !== cancelAt)) {
    const was = Number.isFinite(prev.cancel_at) ? new Date((prev.cancel_at - 15 * 3600) * 1000).toISOString().slice(0, 10) : '終わりの日なし';
    throw new MemberError(`前の押下で Stripe に ${prev.metadata?.plan}・${was}まで の0円の契約ができています。違う場合は Stripe のダッシュボードでその契約を解約してから登録してください`);
  }
  let subId = prev?.id;
  if (!subId && open.length) throw new MemberError('Stripe にこの方の終わっていない契約があります。Stripe のダッシュボードで確かめてください');
  const memo = note?.trim() || undefined;
  if (!subId) {
    const params = {
      customer,
      items: [{ price: zeroPrice, quantity: 1 }],
      cancel_at: cancelAt,
      // grant_until: 終わりの日の上限。後から cancel_at が消えたり延びたりした契約は使えない扱いにする（isValidGrant）
      metadata: { line_user_id: claim.user_id, plan: p, granted_by: GRANTED_BY, grant_until: cancelAt, note: memo },
    };
    const created = await stripe('POST', '/subscriptions', params, { idempotencyKey: `bot-grant-sub-${await sha256hex(JSON.stringify([params, bucket]))}` });
    subId = created?.id;
  }
  if (typeof subId !== 'string' || !/^sub_[A-Za-z0-9]+$/.test(subId)) throw new Error('Stripe: no subscription id');
  // 押し直しで Stripe が前の返事をそのまま返すことがある（同じ鍵は24時間同じ返事）ので、今の契約を取り直して反映する
  const sub = await stripe('GET', `/subscriptions/${subId}`);
  await applySubscription(db, sub, priceToPlan, { live, log, zeroPrices });
  const row = await db.prepare('SELECT status FROM memberships WHERE id=?').bind(sub.id).first();
  const active = !!row && ACTIVE.includes(row.status);
  if (row) await db.prepare('UPDATE memberships SET note=? WHERE id=?').bind(`0円・${endDate}まで${memo ? ` ${memo}` : ''}`, sub.id).run();
  const who = `…${claim.user_id.slice(-6)}`;
  // 成功も失敗も記録に残す
  log(active ? `[BotAlert] 0円の登録: ${who} ${p} ${endDate}まで ${sub.id}`
    : `[BotAlert] 0円の契約 ${sub.id} が有効になっていない（Stripe ${sub.status}・登録 ${row?.status ?? 'なし'}）。Stripe のダッシュボードで確かめる`);
  return { plan: p, person: who, end_date: endDate, status: String(row?.status ?? sub.status ?? ''), active };
}

// 照合に失敗したときに見せるメール。全部は見せない
function maskEmail(e) {
  const s = String(e || '');
  const at = s.indexOf('@');
  return at < 1 ? 'なし' : `${s[0]}***${s.slice(at)}`;
}

// 手入力の登録を外す（消さずに ended にする）。Stripe の契約はここでは外さない（Stripe で解約すると自動で外れる）
export async function endManual(db, key) {
  if (!Number.isSafeInteger(key) || key <= 0) throw new MemberError('外す行の指定が違います');
  const r = await db.prepare(`UPDATE memberships SET status='ended', updated_at=datetime('now') WHERE rowid=? AND source='manual' RETURNING plan`).bind(key).first();
  if (!r) throw new MemberError('手入力の登録だけ外せます（Stripe の契約は Stripe で解約してください）');
  return { key, status: 'ended' };
}
