// 文章を変えたら CONSENT_VERSION を上げる（同意の記録に版を残すため）。

export const CONSENT_VERSION = 'v1.0.0';

// 。友だち追加時に「同意して質問する」「同意しない」のボタン付きで返す。
// 使い道と保存を書き換えた案。保存期間は未決。
export const CONSENT_TEXT = `質問を送る前に、扱いのご説明です。
・使い道: 質問へのお答え、1日の回数の管理、お答えの質の改善、新しい講座やサービスを考えるための参考
・送り先: お答えを作るため、質問文を米国のAnthropic社のAIに送ります。同社は原則、お預かりした内容をAIの学習に使いません
・保存: 質問とお答えを当社の管理する環境に保存し、当社の担当者が読みます。LINEの名前は保存しません。Anthropic社側にも一定期間残ります
・名前・連絡先・病気・会社の機密は書かないでください
同意いただける方は、下のボタンを押してください。詳しくは「記録とプライバシー」をご覧ください。`;

export const CONSENT_AGREED = 'ありがとうございます。聞きたいことを、そのまま送ってください。';
export const CONSENT_DECLINED = '承知しました。同意いただけない場合は、質問をお受けできません。気が変わったら、下のボタンからいつでも同意できます。';
export const CONSENT_REQUIRED = '質問をお受けする前に、扱いのご説明への同意をお願いしています。';

// 説明ページがまだ無いうちは有料の案内を外す
export const FREE_LIMIT_REACHED = (limit, plansUrl) =>
  `今日の${limit}回を使い切りました。日本時間の0時にまた${limit}回使えます。` +
  (/^https:\/\//.test(plansUrl || '') ? `もっと質問したい方向けのプランもあります（${plansUrl}）` : '');
// 有料の公式LINEに、登録の無い人が話しかけたとき
export const PAID_NOT_MEMBER = (freeLineUrl, code) =>
  'このLINEは有料プランの方専用です。ご登録を確認できないため、お答えできません。' +
  (/^https:\/\//.test(freeLineUrl || '') ? `\n無料のLINEはこちら: ${freeLineUrl}` : '') +
  `\n\n外部販売チャネル でご購入の方は、この受付番号を運営へお知らせください: ${code}`;
// 段を移った人が元の段の公式LINEに話しかけたとき（移った先の友だち追加リンクは本人にだけ返す）
export const PAID_MOVED = (label, url) =>
  `${label}にご登録があります。このLINEではお答えできないため、${label}専用の公式LINEからご質問ください。` +
  (/^https:\/\//.test(url || '') ? `\n${url}` : '');
export const PAID_SAFETY_LIMIT = '短い時間に多くの質問が届いたため、今日はここまでにさせてください。日本時間の0時に戻ります';

export const TEXT_ONLY = '文字で質問してください。';
// APIのクレジット切れのとき（回数に数えない）
export const BUSY_REPLY = 'ただいま混み合っていて、お答えを作れません。時間をおいて、もう一度送ってください（今回の分は回数に数えていません）。';
export const ERROR_REPLY = 'すみません、いまお答えを作れませんでした。少し時間をおいて、もう一度送ってください（今回の分は回数に数えていません）。';
export const REFUSAL_REPLY = 'すみません、この質問にはお答えできません。AIの使い方についての質問をどうぞ。';

export const EXAMPLES = `たとえば、こんなふうに聞けます。
1. ChatGPTを開いたけど、何を打てばいいか分からない
2. お客さんへのお礼のメッセージを、AIにどう頼めばいい？
3. 長いメールを短くまとめてもらうには、どう頼めばいい？
4. AIに仕事を頼むとき、会社の情報はどこまで渡していい？
5. 毎週やっている作業をAIに任せられるか知りたい`;

export const REMAINING = (left, limit) => `今日の残りは${left}回です（1日${limit}回・日本時間の0時に戻ります）。`;

// ボタン（リッチメニュー）から届く決まった言葉。回数に数えない。
export const KEYWORD_EXAMPLES = '使い方・質問の例';
export const KEYWORD_REMAINING = '今日の残り回数';
export const KEYWORD_CONTINUE = '続き';
