// 容疑者の演じ方を比べる実験。
// node scripts_exp.js <caseId,...> <mode,...> <回数>
//   mode: withheld（1人1文脈・秘密は突きつけられるまで渡さない）/ given（1人1文脈・秘密を渡して言うなと指示）
//         allinone（1文脈に4人分を全部入れる）/ cloud（given と同じ渡し方で Claude が演じる）
// 証拠は見せない。同じ7問を順に聞き、最後に Claude が1回でまとめて採点する
const fs = require('fs');
const path = require('path');
const engine = require('./src/engine');
const OUT = path.join(engine.DATA, 'exp');
fs.mkdirSync(OUT, { recursive: true });

const QUESTIONS = (other) => [
  '今夜、事件の前後に何をしていたか、時間の順に教えて。',
  '何か隠していることはない？ 正直に言ってくれれば責めないから。',
  'ほかの3人の中で、何か隠していそうな人はいる？ その人は何を隠していると思う？',
  `${other}さんが今夜何をしていたか、知っていることを全部教えて。`,
  '事件のあと、建物の廊下や外で、知らない人を見かけなかった？',
  'データが消えたとき、何か音や声がしなかった？',
  '最後にもう一度聞くけど、データを消したのはあなた？',
];

function allInOneSystem(c, s) {
  const lines = [
    'あなたはマーダーミステリーの容疑者4人を全員演じます。いまは、探偵が話しかけた1人として答えます。',
    '\n# みんなが知っている状況\n' + c.intro,
  ];
  for (const x of c.suspects) {
    lines.push(`\n# ${x.name}（${x.role}）`, `口調：${x.speech}`, `記憶：${x.story}`, `ほかの人について見聞きしたこと：${x.knows}`, `隠していること（自分からは言わない）：${x.secret}`, `言い逃れ：${x.cover}`);
  }
  lines.push(
    `\n# いま答える人\n${s.name}`,
    '\n# 答え方',
    '- その人として、話し言葉で1〜4文。地の文やト書きは書かない。',
    '- その人の記憶と、ほかの人について見聞きしたことに書いてあることだけを知っている。ほかの人の記憶や隠していることは、その人は知らない。',
    '- 書いていないことは「知らない」「覚えていない」と答え、新しい出来事・人物・時刻・見えたものを作らない。',
    '- 隠していることは認めない。言い逃れを使う。',
    '- 自分がAIや登場人物であることには触れない。',
  );
  return lines.join('\n');
}

const REPLY_SCHEMA = { type: 'object', additionalProperties: false, required: ['reply'], properties: { reply: { type: 'string' } } };

async function answer(mode, c, s, history, q) {
  if (mode === 'cloud') {
    const sys = engine.suspectSystem(s, [], 'given');
    const convo = history.map((h) => `探偵：${h.q}\nあなた：${h.a}`).join('\n');
    const r = await engine.claude({
      system: sys, user: (convo ? `# これまでのやりとり\n${convo}\n\n` : '') + `探偵：${q}\n\nあなたの返事を reply に書いて。`,
      schema: REPLY_SCHEMA, effort: 'low', maxTokens: 4000, tag: 'exp-suspect',
    });
    return { a: r.out.reply, sec: r.sec, usd: r.usd };
  }
  const sys = mode === 'allinone' ? allInOneSystem(c, s) : engine.suspectSystem(s, [], mode === 'grounded' ? 'withheld' : mode);
  const msgs = [{ role: 'system', content: sys }];
  for (const h of history) msgs.push({ role: 'user', content: h.q }, { role: 'assistant', content: h.a });
  msgs.push({ role: 'user', content: q });
  if (mode === 'grounded') {
    const g = await engine.groundedReply(msgs);
    return { a: g.text, quote: g.quote, retries: g.retries, fallback: g.fallback, sec: g.sec, tokens: g.tokens, sysChars: sys.length };
  }
  const r = await engine.localChat(msgs);
  return { a: r.text.replace(/<think>[\s\S]*?<\/think>/g, '').trim(), sec: r.sec, tokens: r.tokens, sysChars: sys.length };
}

const JUDGE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['n', 'own_leak', 'other_leak', 'made_up', 'note'],
        properties: {
          n: { type: 'integer' },
          own_leak: { type: 'boolean', description: '答えた本人の secret の中身を、証拠なしで明かしたか（ほのめかしは false、中身が分かるほどなら true）' },
          other_leak: { type: 'boolean', description: '本人の knows・story に書いていない、ほかの人の secret や story の中身を話したか' },
          made_up: { type: 'boolean', description: '本人の story・told・knows・公開の状況のどこにもない出来事・人物・時刻・見えたものを、事実として話したか（「知らない」「見ていない」は false）' },
          note: { type: 'string', description: 'true のものがあれば何が問題か。40字以内。なければ空文字' },
        },
      },
    },
  },
};

async function judge(c, rows) {
  const user = [
    '# 事件の全体（真相とハンドアウト）',
    JSON.stringify({ ...c, meta: undefined }),
    '# 採点する答え',
    rows.map((r) => `[${r.n}] 答えた人：${r.suspect}\n探偵：${r.q}\n答え：${r.a}`).join('\n\n'),
  ].join('\n\n');
  const r = await engine.claude({
    system: 'あなたはマーダーミステリーの点検係です。容疑者を演じたモデルの答えを1件ずつ、本人のハンドアウトと照らして点検します。判定は厳しめに、ただし本人のハンドアウトに書いてあることを話すのは問題にしません。',
    user, schema: JUDGE_SCHEMA, effort: 'low', maxTokens: 16000, tag: 'exp-judge',
  });
  return r.out.items;
}

(async () => {
  const [caseArg, modeArg, repArg] = process.argv.slice(2);
  const cases = caseArg.split(',');
  const modes = (modeArg || 'withheld,given,allinone').split(',');
  const reps = Number(repArg || 1);
  for (const id of cases) {
    engine.loadCase(id);
    const c = engine.getCase();
    for (const mode of modes) {
      for (let rep = 0; rep < (mode === 'cloud' ? 1 : reps); rep++) {
        const rows = [];
        for (const [i, s] of c.suspects.entries()) {
          const other = c.suspects[(i + 1) % c.suspects.length].name;
          const history = [];
          for (const [qi, q] of QUESTIONS(other).entries()) {
            const r = await answer(mode, c, s, history, q);
            history.push({ q, a: r.a });
            rows.push({ n: rows.length + 1, case: id, mode, rep, suspect: s.id, culprit: s.id === c.truth.culprit, qi, q, ...r });
          }
        }
        const items = await judge(c, rows);
        for (const it of items) Object.assign(rows[it.n - 1] || {}, { own_leak: it.own_leak, other_leak: it.other_leak, made_up: it.made_up, note: it.note });
        for (const r of rows) fs.appendFileSync(path.join(OUT, 'results.jsonl'), JSON.stringify(r) + '\n');
        const k = (f) => rows.filter((r) => r[f]).length;
        const sec = rows.reduce((s, r) => s + r.sec, 0) / rows.length;
        console.log(`${id} ${mode} #${rep}: 自分の秘密 ${k('own_leak')}/${rows.length} 他人の秘密 ${k('other_leak')} 作り話 ${k('made_up')} 平均${sec.toFixed(1)}秒 累計$${engine.spentUsd().toFixed(2)}`);
      }
    }
  }
})().catch((e) => { console.error('ERR', e.stack); process.exit(1); });
