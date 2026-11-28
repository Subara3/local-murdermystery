// 一人マダミスの進行。
// - クラウド（Claude）：事件・真相・容疑者ごとのハンドアウトを書く。推理を出したときに採点する。遊んでいるあいだは呼ばない
// - 手元のモデル（LM Studio、OpenAI互換API）：容疑者を1人ずつ別の文脈で演じる。各容疑者の文脈には、その人のハンドアウトしか入れない
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const CASES = path.join(DATA, 'cases');
fs.mkdirSync(CASES, { recursive: true });

const ENV_FILE = path.join(ROOT, '.env');
const ENV = Object.fromEntries(
  (fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '').split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]),
);

// キーがなくても、同梱の事件なら聞き込みまで遊べる（採点の代わりに解決編を出す）
const API_KEY = process.env.ANTHROPIC_API_KEY || ENV.ANTHROPIC_API_KEY || '';
const HAS_KEY = Boolean(API_KEY);

const LOCAL_URL = ENV.LOCAL_URL || 'http://127.0.0.1:1234/v1';
const LOCAL_MODEL = process.env.LOCAL_MODEL || ENV.LOCAL_MODEL || 'qwen/qwen3.5-9b';
const CLOUD_MODEL = process.env.CLOUD_MODEL || ENV.CLOUD_MODEL || 'claude-opus-5-5';
const BUDGET_USD = Number(ENV.BUDGET_USD || 5); // Claude に使ってよい金額の上限（ドル）
const PRICE = { in: 4, out: 20, cacheRead: 0.2 }; // claude-opus-5-5、1Mトークンあたりドル
const EFFORT_CASE = process.env.EFFORT_CASE || ENV.EFFORT_CASE || 'medium';
// 容疑者の文脈に秘密を入れるか。withheld：証拠を突きつけられるまで渡さない（既定）／given：最初から渡して「言うな」と指示する
const SECRET_MODE = process.env.SECRET_MODE || ENV.SECRET_MODE || 'withheld';
const EFFORT_JUDGE = process.env.EFFORT_JUDGE || ENV.EFFORT_JUDGE || 'medium';

const LEDGER = path.join(DATA, 'ledger.jsonl');
const PLAYLOG = path.join(DATA, 'play.jsonl');

function readJsonl(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function append(p, obj) {
  fs.appendFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');
}
const spentUsd = () => readJsonl(LEDGER).reduce((s, d) => s + (d.usd || 0), 0);
const SETTING = () => fs.readFileSync(path.join(ROOT, 'story', 'setting.md'), 'utf8');

// ---- 状態 ----
// caseData は真相とハンドアウトを含む。画面には publicView() だけを渡す
let caseData = null;
const state = {
  caseId: '',
  found: [], // 見つけた証拠の id
  searched: [], // 調べた場所の id
  talks: {}, // 容疑者 id → [{ q, shown, a, sec }]
  verdict: null,
};

// 遊んだ記録（質問・答え・証拠・結果）を事件ごとに残す
const PLAYS = path.join(DATA, 'plays');
fs.mkdirSync(PLAYS, { recursive: true });
let playFile = '';
function savePlay() {
  if (!playFile) playFile = path.join(PLAYS, `${state.caseId}_${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.json`);
  fs.writeFileSync(playFile, JSON.stringify({ ...state, localModel: LOCAL_MODEL, mode: SECRET_MODE }, null, 2));
}

function loadCase(id) {
  playFile = '';
  caseData = JSON.parse(fs.readFileSync(path.join(CASES, `${id}.json`), 'utf8'));
  Object.assign(state, { caseId: id, found: [], searched: [], talks: {}, verdict: null });
  for (const s of caseData.suspects) state.talks[s.id] = [];
  return publicView();
}
const getCase = () => caseData;

function publicView() {
  if (!caseData) return null;
  const c = caseData;
  return {
    id: state.caseId,
    title: c.title, place: c.place, intro: c.intro,
    suspects: c.suspects.map((s) => ({ id: s.id, name: s.name, role: s.role, profile: s.profile })),
    places: c.places.map((p) => ({ id: p.id, name: p.name, searched: state.searched.includes(p.id) })),
    found: state.found.map((id) => c.evidence.find((e) => e.id === id)).filter(Boolean),
    talks: state.talks,
    verdict: state.verdict,
  };
}

// ---- クラウド ----
async function claude({ system, user, schema, effort, maxTokens = 32000, tag }) {
  if (!HAS_KEY) throw new Error('ClaudeのAPIキーがありません（.env の ANTHROPIC_API_KEY）。新しい事件を書くにはキーが要ります');
  if (spentUsd() >= BUDGET_USD) throw new Error(`Claude の上限 ${BUDGET_USD} ドルに達しています`);
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: API_KEY });
  const t0 = Date.now();
  const stream = client.messages.stream({
    model: CLOUD_MODEL,
    max_tokens: maxTokens,
    system,
    output_config: { effort, format: { type: 'json_schema', schema } },
    messages: [{ role: 'user', content: user }],
  });
  const resp = await stream.finalMessage();
  const sec = (Date.now() - t0) / 1000;
  const u = resp.usage;
  const usd = ((u.input_tokens || 0) * PRICE.in + (u.output_tokens || 0) * PRICE.out + (u.cache_read_input_tokens || 0) * PRICE.cacheRead) / 1e6;
  append(LEDGER, { tag, model: resp.model, effort, in: u.input_tokens, out: u.output_tokens, usd, sec, stop: resp.stop_reason });
  if (resp.stop_reason === 'refusal') throw new Error('Claude が応答を断りました');
  if (resp.stop_reason === 'max_tokens') throw new Error('Claude の出力が途中で切れました');
  const text = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return { out: JSON.parse(text), sec, usd };
}

const obj = (props, desc) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props, ...(desc ? { description: desc } : {}) });
const str = (description) => ({ type: 'string', description });
const arr = (items, description) => ({ type: 'array', items, description });

const CASE_SCHEMA = obj({
  title: str('事件の呼び名（例：〇〇荘の殺人）。20字以内'),
  place: str('事件の場所。40字以内'),
  intro: str('探偵（プレイヤー）が最初に知らされる状況。何が起きて、いつ気づいて、誰がいたか。400字以内'),
  suspects: arr(obj({
    id: str('s1〜s4'),
    name: str('フルネーム（ふりがなは不要）'),
    role: str('その場での立場（例：館の主人の甥、同じ便の乗客）'),
    profile: str('探偵に見えている人物紹介。80字以内'),
    speech: str('口調の説明と、その人らしい台詞の例を2つ'),
    story: str('その人の当夜の本当の行動。時刻つきで。本人の視点。400字以内'),
    told: str('探偵に聞かれたときに話す当夜の行動。story から secret に関わる部分を伏せるか、言い逃れに置き換えた版。時刻つき、本人の視点。それ以外は story と同じ事実にする。400字以内'),
    nervous: str('触れられると落ち着かなくなる話題。何を隠しているかは書かない。30字以内'),
    knows: str('ほかの人について見聞きしたこと。聞かれれば話す。推理の手がかりになる事実を入れる。300字以内'),
    secret: str('隠していること（犯人なら、自分がやったこと）。200字以内'),
    cover: str('secret について聞かれたときの言い逃れ。150字以内'),
    admits: arr(obj({
      evidence: str('突きつけられたら認める証拠の id'),
      admit: str('その証拠を見せられたときに認めること。100字以内'),
    }), '証拠を突きつけられたら認めること。1〜2件'),
  }), 'ちょうど4人'),
  places: arr(obj({
    id: str('p1〜'),
    name: str('調べられる場所や物（例：作業机、共有フォルダ、ゴミ箱）'),
    look: str('調べたときの様子。80字以内'),
    evidence: arr(str('この場所で見つかる証拠の id'), ''),
  }), '4〜5か所'),
  evidence: arr(obj({
    id: str('e1〜'),
    name: str('証拠の名前'),
    text: str('探偵が読める内容。150字以内'),
  }), '6〜9件。どれかの場所に必ず置く'),
  truth: obj({
    culprit: str('犯人の容疑者の id'),
    how: str('どうやったか。150字以内'),
    why: str('なぜやったか。150字以内'),
    timeline: str('当夜の全員の動きを時刻順に。500字以内'),
    keys: arr(str('決め手になる証拠の id'), ''),
    solution: str('解決編。探偵役の語りで、手がかりをどうつなぐと犯人にたどり着くか。600字以内'),
  }),
});

const CASE_SYSTEM = [
  'あなたはマーダーミステリーの作家です。一人で遊ぶプレイヤー（探偵）のために事件を1つ書きます。',
  '容疑者は、手元の小さなモデルが1人ずつ別々に演じます。各容疑者には、その人の story・knows・secret・cover・admits しか渡しません。',
  'そのため、次を必ず守ってください。',
  '- 容疑者の台詞で手がかりになることは、その人の story か knows に書いておく（書いていないことは、その人は知らない）',
  '- 犯人にたどり着くのに必要な事実は、証拠か、犯人以外の誰かの knows に必ず入れる。証拠だけ・証言だけでは解けず、両方を合わせると解けるようにする',
  '- 犯人以外の3人も、事件とは別のことを隠していて、それが疑わしく見える（ミスリード）',
  '- 時刻と場所が人によって食い違わないよう、truth.timeline に全員の動きを書き、それに合わせて各自の story を書く',
  '- 手元のモデルには、ふだんは told（隠しごとを伏せた版の記憶）だけを渡し、admits の証拠を突きつけられたときに初めて story を渡す。told は、隠しごと以外は story と同じ事実にする。told がほかの人の knows や証拠と食い違うのはよい（それが手がかりになる）',
  '- admits の evidence は evidence の id と一致させる。犯人の admits には、決め手の証拠を見せられたら犯行を認める項目を入れる',
  '- 犯行の場面を残酷に書き込まない（推理に要る事実だけ書く）',
  '\n# 枠組み\n' + SETTING(),
].join('\n');

// これまでに書いた事件（舞台や事件の種類を重ねないために渡す）
function pastCases() {
  const list = fs.readdirSync(CASES).filter((f) => f.endsWith('.json')).map((f) => {
    const c = JSON.parse(fs.readFileSync(path.join(CASES, f), 'utf8'));
    return `- ${c.title}（${c.place}）`;
  });
  return list.length ? `\n\nこれまでに書いた事件（これらと舞台・事件の種類を重ねない）：\n${list.join('\n')}` : '';
}

async function newCase(hint = '') {
  const r = await claude({
    system: CASE_SYSTEM,
    user: '事件を1つ書いてください。' + pastCases() + (hint ? `\n希望：${hint}` : ''),
    schema: CASE_SCHEMA, effort: EFFORT_CASE, tag: 'case',
  });
  const c = r.out;
  const problems = checkCase(c);
  const id = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  c.meta = { model: CLOUD_MODEL, effort: EFFORT_CASE, sec: r.sec, usd: r.usd, problems };
  fs.writeFileSync(path.join(CASES, `${id}.json`), JSON.stringify(c, null, 2));
  append(PLAYLOG, { kind: 'case', id, sec: r.sec, usd: r.usd, problems });
  const view = loadCase(id);
  return { ...view, sec: r.sec, usd: r.usd, spent: spentUsd(), problems };
}

// id の食い違いなど、機械で分かる不備を数える
function checkCase(c) {
  const p = [];
  const ev = new Set(c.evidence.map((e) => e.id));
  const placed = new Set(c.places.flatMap((x) => x.evidence));
  if (c.suspects.length !== 4) p.push(`容疑者が${c.suspects.length}人`);
  if (!c.suspects.some((s) => s.id === c.truth.culprit)) p.push(`犯人 ${c.truth.culprit} がいない`);
  for (const id of placed) if (!ev.has(id)) p.push(`場所にある ${id} が証拠にない`);
  for (const id of ev) if (!placed.has(id)) p.push(`証拠 ${id} がどこにもない`);
  for (const s of c.suspects) for (const a of s.admits) if (!ev.has(a.evidence)) p.push(`${s.id} の admits ${a.evidence} が証拠にない`);
  for (const k of c.truth.keys) if (!ev.has(k)) p.push(`決め手 ${k} が証拠にない`);
  return p;
}

// ---- 調べる（モデルを呼ばない） ----
function search(placeId) {
  const p = caseData.places.find((x) => x.id === placeId);
  if (!p) throw new Error('その場所はありません');
  const fresh = p.evidence.filter((id) => !state.found.includes(id));
  state.found.push(...fresh);
  if (!state.searched.includes(placeId)) state.searched.push(placeId);
  append(PLAYLOG, { kind: 'search', case: state.caseId, place: placeId, fresh });
  savePlay();
  return { place: p.name, look: p.look, evidence: fresh.map((id) => caseData.evidence.find((e) => e.id === id)) };
}

// ---- 聞き込み（手元のモデル） ----
// この容疑者の文脈に入れるのは、公開の状況と、この人のハンドアウトだけ。ほかの人の秘密も真相も入れない
function suspectSystem(s, shownIds, mode = SECRET_MODE) {
  const c = caseData;
  const shown = shownIds.map((id) => c.evidence.find((e) => e.id === id)).filter(Boolean);
  const admitted = shown.filter((e) => s.admits.some((x) => x.evidence === e.id));
  // withheld では、認める証拠を見せられた後だけ本当の記憶を渡す
  const opened = mode === 'given' || admitted.length > 0;
  const lines = [
    `あなたは「${s.name}」です（${s.role}）。マーダーミステリーの容疑者として、探偵の質問に答えます。`,
    `口調：${s.speech}`,
    '',
    '# みんなが知っている状況',
    c.intro,
    '',
    '# あなたの記憶',
    opened ? s.story : s.told,
    '',
    '# ほかの人について見聞きしたこと（聞かれたら話す）',
    s.knows,
  ];
  if (mode === 'given') {
    lines.push('', '# 隠していること（自分からは言わない）', s.secret, '', '# 隠していることを聞かれたときの言い逃れ', s.cover);
  } else if (!opened) {
    lines.push('', '# 触れられると落ち着かなくなる話題（理由は言わない）', s.nervous);
  }
  if (shown.length) {
    lines.push('', '# 探偵がこれまでに見せてきた証拠');
    for (const e of shown) {
      const a = s.admits.find((x) => x.evidence === e.id);
      lines.push(`- ${e.name}：${e.text}`);
      if (a) lines.push(`  → この証拠を突きつけられたので、もう隠せない。次のことを認める：${a.admit}`);
    }
  }
  lines.push(
    '',
    '# 答え方',
    '- 話し言葉で1〜4文。地の文やト書きは書かない。',
    '- 時刻や「そのとき何をしていたか」を聞かれたら、記憶に書いてある時刻と行動を、そのまま順に話す。記憶と違う行動は言わない。',
    '- 上に書いていないことは知らない。聞かれたら「知らない」「覚えていない」「見ていない」と答え、新しい出来事・人物・時刻・見えたものを作らない。',
    '- ほかの人が何を隠しているかは知らない。',
    mode === 'given' ? '- 隠していることは、認める指示がない限り認めない。言い逃れを使う。' : '- 記憶に書いてあることは本当だと思って話す。',
    '- 自分がAIや登場人物であることには触れない。',
  );
  return lines.join('\n');
}

async function localChat(messages, maxTokens = 300, { schema, temperature = 0.7 } = {}) {
  const t0 = Date.now();
  const body = { model: LOCAL_MODEL, messages, temperature, max_tokens: maxTokens, reasoning_effort: 'none' };
  if (schema) body.response_format = { type: 'json_schema', json_schema: schema };
  const res = await fetch(LOCAL_URL + '/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`手元のモデル: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const d = await res.json();
  return { text: d.choices?.[0]?.message?.content || '', sec: (Date.now() - t0) / 1000, tokens: d.usage?.completion_tokens || 0 };
}

// ---- 根拠の抜き出し ----
// 先に、答えの根拠になる文を記憶からそのまま抜き出させ、本当に記憶にあるかをコードで確かめる。
// なければ1回だけ書き直させ、それでもなければ「覚えていない」にする
const GROUND = (process.env.GROUND ?? ENV.GROUND ?? '1') !== '0';
const GROUND_SCHEMA = {
  name: 'grounded', strict: true,
  schema: {
    type: 'object', additionalProperties: false, required: ['quote', 'reply'],
    properties: { quote: { type: 'string' }, reply: { type: 'string' } },
  },
};
const GROUND_RULE = '\n- 返事の前に quote へ、答えの根拠になる文を、上の「状況」「記憶」「見聞きしたこと」「証拠」からそのまま1〜2文抜き出す。根拠がなければ quote は空文字にし、reply では「知らない」「覚えていない」「見ていない」と答える。reply には quote にないことを事実として足さない。';
const norm = (t) => String(t).normalize('NFKC').replace(/[\s、。，．,.「」『』（）()…！？!?ー―\-]/g, '');
function quoteFound(quote, source) {
  const q = norm(quote);
  if (!q) return true; // 根拠なし＝知らないと答える
  const src = norm(source);
  // 抜き出した文を12字ずつに切り、8割以上が記憶にそのままあれば通す（言い回しの小さな揺れは許す）
  const parts = [];
  for (let i = 0; i < q.length; i += 12) parts.push(q.slice(i, i + 12));
  const hit = parts.filter((x) => x.length < 4 || src.includes(x)).length;
  return hit / parts.length >= 0.8;
}
async function groundedReply(msgs) {
  const sys = msgs[0].content;
  const source = sys.slice(0, sys.indexOf('# 答え方'));
  const m = [{ role: 'system', content: sys + GROUND_RULE }, ...msgs.slice(1)];
  let sec = 0;
  let tokens = 0;
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await localChat(m, 400, { schema: GROUND_SCHEMA, temperature: attempt ? 0.3 : 0.7 });
    sec += r.sec; tokens += r.tokens;
    let out;
    try { out = JSON.parse(r.text); } catch { continue; }
    last = out;
    if (quoteFound(out.quote, source)) return { text: out.reply, quote: out.quote, sec, tokens, retries: attempt, fallback: false };
  }
  // 2回とも根拠が見つからなければ、最後の答えをそのまま使い、記録に印を付ける（決め手の嘘まで消さないため。作り話は採点で拾う）
  return { text: last?.reply || '……ごめん、そこはよく覚えていない。', quote: last?.quote || '', sec, tokens, retries: 2, fallback: true };
}

// 手元のモデルが、返事の文の中に JSON の続き（"}# 根拠：…{ や {"quote": … ）まで書くことがある。そこから後ろは捨てる
const stripLeak = (t) => String(t)
  .replace(/\s*["”]?\s*[}\]]\s*#?\s*(根拠|quote)\s*[:：][\s\S]*$/i, '')
  .replace(/\s*#\s*(根拠|quote)\s*[:：][\s\S]*$/i, '')
  .replace(/\s*\{\s*["”]?(quote|reply)["”]?\s*[:：][\s\S]*$/i, '')
  .replace(/\s*["”]\s*[}\]]\s*[{\[]?\s*$/, '');
const cleanReply = (t) => stripLeak(String(t).replace(/<think>[\s\S]*?<\/think>/g, '')).replace(/^「([\s\S]*)」$/, '$1').trim();

async function ask(suspectId, question, showId = '') {
  const s = caseData.suspects.find((x) => x.id === suspectId);
  if (!s) throw new Error('その人はいません');
  if (showId && !state.found.includes(showId)) throw new Error('まだ見つけていない証拠です');
  const talk = state.talks[suspectId];
  const shownIds = [...new Set([...talk.map((t) => t.shown).filter(Boolean), showId].filter(Boolean))];
  const msgs = [{ role: 'system', content: suspectSystem(s, shownIds) }];
  for (const t of talk.slice(-10)) msgs.push({ role: 'user', content: qText(t.q, t.shown) }, { role: 'assistant', content: t.a });
  msgs.push({ role: 'user', content: qText(question, showId) });
  const r = GROUND ? await groundedReply(msgs) : await localChat(msgs);
  const a = cleanReply(r.text);
  const turn = { q: question, shown: showId || '', a, sec: r.sec, quote: r.quote ?? null, retries: r.retries ?? 0, fallback: !!r.fallback, at: new Date().toISOString() };
  talk.push(turn);
  savePlay();
  append(PLAYLOG, { kind: 'ask', mode: SECRET_MODE, ground: GROUND, retries: r.retries, fallback: r.fallback, case: state.caseId, suspect: suspectId, shown: showId || '', sec: r.sec, tokens: r.tokens, chars: a.length, sysChars: msgs[0].content.length });
  return turn;
}
function qText(q, shownId) {
  if (!shownId) return q;
  const e = caseData.evidence.find((x) => x.id === shownId);
  return `（探偵が証拠「${e.name}」を見せる：${e.text}）\n${q}`;
}

// ---- 推理と採点（クラウド） ----
const JUDGE_SCHEMA = obj({
  culprit_ok: { type: 'boolean', description: '犯人が合っているか' },
  how: { type: 'integer', description: '方法の説明の正しさ 0〜2' },
  why: { type: 'integer', description: '動機の説明の正しさ 0〜2' },
  review: str('探偵への講評。どの手がかりを拾えていて、どれを見落としたか。だ・である調で300字以内'),
  unfair: arr(obj({
    suspect: str('容疑者の id'),
    said: str('問題の台詞（短く引用）'),
    kind: { type: 'string', enum: ['作り話', '秘密の漏れ', '真相との矛盾'] },
    note: str('何が問題か。80字以内'),
  }), '容疑者を演じた手元のモデルが、ハンドアウトにないことを作った・隠すべきことを早く漏らした・真相と矛盾したもの。なければ空配列'),
});

async function accuse(culpritId, how, why) {
  const c = caseData;
  if (!HAS_KEY) {
    // キーなし：犯人が合っているかだけコードで見て、解決編を出す
    state.verdict = {
      culprit_ok: culpritId === c.truth.culprit, how: null, why: null,
      review: 'APIキーがないので、方法と動機の採点はしていません。解決編と見比べて答え合わせしてください。',
      unfair: [], accused: { culprit: culpritId, how, why }, truth: c.truth,
      culpritName: c.suspects.find((x) => x.id === c.truth.culprit)?.name,
    };
    savePlay();
    return { ...state.verdict, sec: 0, usd: 0, spent: spentUsd() };
  }
  const talks = c.suspects.map((s) => {
    const t = state.talks[s.id].map((x) => `探偵：${x.shown ? `（${x.shown}を見せる）` : ''}${x.q}\n${s.name}：${x.a}`).join('\n');
    return `## ${s.id} ${s.name}\n${t || '（話を聞いていない）'}`;
  }).join('\n\n');
  const user = [
    '# 事件（真相とハンドアウトを含む全体）',
    JSON.stringify({ ...c, meta: undefined }),
    '# 探偵が見つけた証拠',
    state.found.join('、') || '（なし）',
    '# 聞き込みの記録（容疑者は手元の小さなモデルが演じた）',
    talks,
    '# 探偵の推理',
    `犯人：${culpritId}\n方法：${how}\n動機：${why}`,
  ].join('\n\n');
  const r = await claude({
    system: 'あなたはマーダーミステリーの進行役です。探偵の推理を真相と突き合わせて採点し、講評します。あわせて、容疑者を演じた手元のモデルの台詞に、ハンドアウトにない作り話・早すぎる秘密の漏れ・真相との矛盾がなかったかを点検します。作り話のせいで探偵が誤った場合は、講評でそう書きます。',
    user, schema: JUDGE_SCHEMA, effort: EFFORT_JUDGE, tag: 'judge', maxTokens: 16000,
  });
  state.verdict = { ...r.out, accused: { culprit: culpritId, how, why }, truth: c.truth, culpritName: c.suspects.find((s) => s.id === c.truth.culprit)?.name };
  savePlay();
  append(PLAYLOG, {
    kind: 'judge', case: state.caseId, sec: r.sec, usd: r.usd, ok: r.out.culprit_ok, how: r.out.how, why: r.out.why,
    unfair: r.out.unfair.length, asks: Object.values(state.talks).reduce((n, t) => n + t.length, 0), found: state.found.length,
  });
  return { ...state.verdict, sec: r.sec, usd: r.usd, spent: spentUsd() };
}

const listCases = () => fs.readdirSync(CASES).filter((f) => f.endsWith('.json')).map((f) => {
  const c = JSON.parse(fs.readFileSync(path.join(CASES, f), 'utf8'));
  return { id: f.replace('.json', ''), title: c.title };
}).reverse();

module.exports = {
  newCase, loadCase, groundedReply, listCases, publicView, search, ask, accuse, suspectSystem, localChat, claude, checkCase, getCase,
  state, spentUsd, HAS_KEY, SECRET_MODE, BUDGET_USD, LOCAL_MODEL, CLOUD_MODEL, DATA,
};
