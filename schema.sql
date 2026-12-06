-- AI Membership Bot D1スキーマ。account は 'free'（無料の公式LINE）/'plan1'・'plan2'・'plan3'。

-- 同意。同意前の質問は保存もAnthropicへの送信もしない。
CREATE TABLE IF NOT EXISTS consents (
  account TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('agreed','declined')),
  text_version TEXT NOT NULL,     -- 同意文の版
  decided_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account, user_id)
);

-- 1日の回数（JSTの日付ごと）。UPSERTの条件付き更新で上限を超えないように数える。
CREATE TABLE IF NOT EXISTS daily_usage (
  account TEXT NOT NULL,
  user_id TEXT NOT NULL,
  jst_date TEXT NOT NULL,
  count INTEGER NOT NULL,
  free_cont INTEGER NOT NULL DEFAULT 0,  -- 回数に数えなかった「続き」の数（同時の連打で抜けないよう同じく条件付きで数える）
  declined_free INTEGER NOT NULL DEFAULT 0,  -- 回数に数えなかった「断った返事」の数（1日の上限と同じ数まで）
  PRIMARY KEY (account, user_id, jst_date)
);

-- 会話の記憶（同じ人の直前3往復・その日のうちだけ）。日付が変わった行は毎日の掃除で消す。
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  user_id TEXT NOT NULL,
  jst_date TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  free_continuation INTEGER NOT NULL DEFAULT 0,  -- 回数に数えなかった「続き」なら1
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_turns_user ON turns (account, user_id, jst_date, id);

-- 取り込みの確認位置（裏側が「ここまで受け取った」と返したid）。毎日の掃除は、ここまでの行（期限を過ぎたもの）だけを消す。
-- served_id は bot が実際に渡した最後のid。確認位置はこれを超えられない（渡していない行を「受け取った」ことにして消させない）。
CREATE TABLE IF NOT EXISTS export_ack (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  acked_id INTEGER NOT NULL,
  served_id INTEGER NOT NULL DEFAULT 0
);

-- 質問の記録（上限超えも含めて全部。同意ボタンを出す設定のときは同意後の質問だけ。答えには使わない）。裏側が /admin/export で取り込み、蓄積は取り込み先（外部ストレージ）で持つ。
CREATE TABLE IF NOT EXISTS question_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  user_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,                     -- botが返した文（上限・拒否・エラーではNULL）
  outcome TEXT NOT NULL DEFAULT 'pending',  -- pending / answered / declined / refused / limit / error / send_failed（答えは作ったがLINEへの送信に失敗。届いたかは不明のこともある）/ incomplete（途中で落ちた）/ no_credit
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  researched INTEGER NOT NULL DEFAULT 0,  -- その場でWebを調べて答えたら1
  sources TEXT                     -- 調べた出典のURL（改行区切り）
);
CREATE INDEX IF NOT EXISTS ix_qlog_created ON question_log (created_at);

-- Curated Q&A answer book managed by operators.
-- 利用者の質問はそのまま入れず、AIが一般的な問いに言い換えた「主題」だけを入れる（ほかの人への答えに、個人の文が混ざらないように）。
CREATE TABLE IF NOT EXISTS answer_book (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic TEXT NOT NULL,
  answer TEXT NOT NULL,
  sources TEXT,
  status TEXT NOT NULL DEFAULT 'uncorrected' CHECK (status IN ('uncorrected','corrected','rejected')),
  question_log_id INTEGER,          -- 元になった質問の記録（取り込み先で突き合わせるため）
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_answer_book_status ON answer_book (status, id);
CREATE INDEX IF NOT EXISTS ix_qlog_pending ON question_log (id) WHERE outcome = 'pending';

-- LINEの再送で同じイベントを二度処理しない。
CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- プッシュで返した回数（月ごと）。無料プランは月200通なので、100通を超えたら知らせる。
CREATE TABLE IF NOT EXISTS push_count (
  account TEXT NOT NULL,
  jst_month TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (account, jst_month)
);

-- 有料の段の登録。1行が1つの契約。
-- Stripe で払った人は Stripe の契約ID（sub_…）、運営が手で登録した人（外部販売チャネル）は manual:<LINEのID> を id にする。
-- 段ごとの公式LINEは「その段で有効な行があるか」だけを見る。段を移ると同じ契約の plan が変わり、元の段では答えなくなる。
CREATE TABLE IF NOT EXISTS memberships (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,            -- LINEのID（4つの公式LINEとLINEログインを同じプロバイダーの下に作るので共通）
  plan TEXT NOT NULL,               -- plan1 / plan2 / plan3
  source TEXT NOT NULL CHECK (source IN ('stripe','manual')),
  status TEXT NOT NULL,             -- Stripe の契約の状態（active・past_due・canceled 等）。手入力は active / ended
  customer_id TEXT,                 -- Stripe の顧客ID
  note TEXT,                        -- 手入力のメモ（どこで買った人か）
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_memberships_user ON memberships (user_id, plan);

-- 有料の公式LINEに、登録の無い人が話しかけたときに渡す受付番号（外部販売チャネル で買った人を運営が登録するため）。
-- お客さんはこの番号を運営に伝えるだけ。運営は管理画面で番号を入れて登録する（LINEのIDを人が扱わない）。
CREATE TABLE IF NOT EXISTS claim_codes (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  account TEXT NOT NULL,            -- 話しかけた公式LINE（= 登録する段の既定）
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, account)
);
