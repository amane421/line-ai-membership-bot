// Anthropic の呼び出し。client を引数で受け取る（試験で差し替えるため）。
// 知識・回答集・AI自身の知識だけで答える（Web は見ない）。

export const ANSWER_FORMAT = {
  type: 'json_schema',
  schema: {
    type: 'object',
    properties: {
      answer: { type: 'string', description: '利用者へ返す文' },
      declined: { type: 'boolean', description: '「答えない範囲」に当たり、断ったときだけ true' },
    },
    required: ['answer', 'declined'],
    additionalProperties: false,
  },
};

function textOf(res) {
  return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

/**
 * opts: { client, model, system(answerBook) → system blocks, log, timeoutMs }
 * 返り値の関数 ask(messages, answerBook) → { text, declined } | { refused: true }
 */
export function makeAsk({ client, model, system, log = console.log, timeoutMs = 15000 }) {
  return async (messages, answerBook = []) => {
    const res = await client.messages.create({
      model,
      max_tokens: 2000,
      output_config: { effort: 'low', format: ANSWER_FORMAT },
      system: system(answerBook),
      messages,
    }, { timeout: timeoutMs });
    log(`[MembershipBot] usage in=${res.usage.input_tokens} cache_read=${res.usage.cache_read_input_tokens ?? 0} cache_write=${res.usage.cache_creation_input_tokens ?? 0} out=${res.usage.output_tokens} stop=${res.stop_reason}`);
    // Haiku 5.5 の安全上の拒否は代わりのモデルへ回せないので、決まった返事で返す
    if (res.stop_reason === 'refusal') {
      log(`[MembershipBot] 拒否 category=${res.stop_details?.category ?? 'null'}`);
      return { refused: true };
    }
    if (res.stop_reason === 'max_tokens') throw new Error('answer cut off (max_tokens)');
    const parsed = JSON.parse(textOf(res));
    const out = { text: String(parsed.answer || '').trim(), declined: parsed.declined === true };
    if (!out.text) throw new Error(`empty answer (stop_reason=${res.stop_reason})`);
    return out;
  };
}
