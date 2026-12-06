// 運営（講師）の管理画面 GET /members。
// 画面そのものには何も入っていない。合言葉（MEMBERS_TOKEN）を入れると /members/api/* を Authorization ヘッダーつきで呼ぶ
// （Cookie を使わないので、他のサイトから勝手に登録させられることがない）。合言葉はこのタブを閉じると消える（sessionStorage）。

export const MEMBERS_PAGE = `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>有料プランの登録</title>
<style>
:root{--fg:#222;--bg:#fff;--line:#ddd;--muted:#666}
@media (prefers-color-scheme: dark){:root{--fg:#eee;--bg:#1b1b1b;--line:#444;--muted:#aaa}}
body{font-family:system-ui,sans-serif;max-width:860px;margin:1.5rem auto;padding:0 16px;color:var(--fg);background:var(--bg);line-height:1.6}
input,select,button{font:inherit;padding:.4rem .6rem;margin:.2rem 0}
table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{border-bottom:1px solid var(--line);padding:.35rem;text-align:left}
.muted{color:var(--muted);font-size:.85rem}#msg{min-height:1.5rem;font-weight:bold}
.wrap{overflow-x:auto}
</style></head><body>
<h1 style="font-size:1.3rem">有料プランの登録（外部販売チャネル でご購入の方）</h1>
<p class="muted">Stripe で払った人は自動で登録・解除されます。ここで扱うのは、Stripe を通らずに買った人だけです。</p>
<section><label>合言葉 <input id="token" type="password" autocomplete="off" size="40"></label>
<button id="load">一覧を読む</button></section>
<h2 style="font-size:1.1rem">登録する（Stripe に0円の契約を作る）</h2>
<p class="muted">お客さんが有料の公式LINEに話しかけると、「受付番号」（例: ABCD-EF23）が返ります。その番号と、動画サイトにログインするメールアドレスをお客さんから聞いて入れてください。
Stripe に0円の契約ができ、公式LINEと動画サイトの両方で使えるようになります。終わりの日が終わると自動で外れます。早めに外すときは Stripe のダッシュボードでその契約を解約してください。</p>
<form id="grant"><input id="g_email" type="email" placeholder="メールアドレス" required size="28" autocomplete="off">
<input id="g_code" placeholder="受付番号" required size="12">
<select id="g_plan" required><option value="">段を選ぶ</option><option value="plan1">plan1（名前なし・Standard）</option><option value="plan2">plan2（Pro Plan）</option><option value="plan3">plan3（Enterprise Plan）</option></select>
<label>終わりの日 <input id="g_end" type="date" required></label>
<input id="g_note" placeholder="メモ（例: 外部販売チャネル 10/22購入）" size="28" maxlength="200">
<button id="g_btn">登録する</button></form>
<p id="msg"></p>
<details><summary class="muted">予備: Stripe を通さずに登録する（Stripe が使えないときだけ。動画サイトには伝わりません）</summary>
<form id="reg"><input id="code" placeholder="受付番号" required size="12">
<select id="plan"><option value="">番号を受け取った公式LINEの段</option><option value="plan1">plan1</option><option value="plan2">plan2</option><option value="plan3">plan3</option></select>
<input id="note" placeholder="メモ" size="28" maxlength="200">
<button>Stripe を通さずに登録する</button></form></details>
<h2 style="font-size:1.1rem">登録の一覧</h2>
<div class="wrap"><table><thead><tr><th>人（LINEのID末尾）</th><th>段</th><th>経路</th><th>状態</th><th>メモ</th><th>更新</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>
<script>
const $ = (id) => document.getElementById(id);
try { $('token').value = sessionStorage.getItem('members_token') || ''; } catch (_) {}
const say = (t) => { $('msg').textContent = t; };
async function api(path, body) {
  const token = $('token').value.trim();
  try { sessionStorage.setItem('members_token', token); } catch (_) {}
  const res = await fetch('/members/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(res.status === 401 ? '合言葉が違います' : text);
  return JSON.parse(text);
}
function cell(tr, v) { const td = document.createElement('td'); td.textContent = v == null ? '' : String(v); tr.appendChild(td); return td; }
async function load() {
  try {
    const { rows } = await api('list');
    const tb = $('rows'); tb.textContent = '';
    for (const r of rows) {
      const tr = document.createElement('tr');
      cell(tr, r.person); cell(tr, r.plan); cell(tr, r.source === 'manual' ? '手入力' : 'Stripe');
      cell(tr, r.active ? '有効' : '外れている（' + r.status + '）'); cell(tr, r.note); cell(tr, r.updated_at);
      const td = cell(tr, '');
      if (r.source === 'manual' && r.active) {
        const b = document.createElement('button'); b.textContent = '外す';
        b.onclick = async () => { if (!confirm(r.person + ' の登録を外します')) return;
          try { await api('end', { key: r.key }); say('外しました'); load(); } catch (e) { say(e.message); } };
        td.appendChild(b);
      }
      tb.appendChild(tr);
    }
    say(rows.length + '件');
  } catch (e) { say(e.message); }
}
$('load').onclick = load;
$('grant').onsubmit = async (e) => {
  e.preventDefault();
  $('g_btn').disabled = true; say('Stripe に登録しています…');
  try {
    const r = await api('grant', { email: $('g_email').value, code: $('g_code').value, plan: $('g_plan').value || undefined,
      end_date: $('g_end').value, note: $('g_note').value || undefined });
    say(r.active ? '登録しました（' + r.person + '・' + r.plan + '・' + r.end_date + 'まで）'
      : 'Stripe に契約はできましたが、まだ有効になっていません（' + r.status + '）。Stripe のダッシュボードで確かめてください');
    for (const id of ['g_email', 'g_code', 'g_plan', 'g_end', 'g_note']) $(id).value = ''; // 次の人を前の人の段・日付で登録しないように
    load();
  } catch (err) { say(err.message); } finally { $('g_btn').disabled = false; }
};
$('reg').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('register', { code: $('code').value, plan: $('plan').value || undefined, note: $('note').value || undefined });
    say('登録しました（' + r.person + '・' + r.plan + '）'); $('code').value = ''; $('note').value = ''; load();
  } catch (err) { say(err.message); }
};
</script></body></html>`;
