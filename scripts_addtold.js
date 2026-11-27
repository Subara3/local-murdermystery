// told / nervous がない古い事件に、Claude で書き足す
const fs = require('fs');
const path = require('path');
const engine = require('./src/engine');
const id = process.argv[2];
const p = path.join(engine.DATA, 'cases', id + '.json');
const c = JSON.parse(fs.readFileSync(p, 'utf8'));
const S = { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'told', 'nervous'], properties: { id: { type: 'string' }, told: { type: 'string' }, nervous: { type: 'string' } } } } } };
(async () => {
  const r = await engine.claude({
    system: 'マーダーミステリーのハンドアウトを書き足します。',
    user: '各容疑者について、told（探偵に聞かれたときに話す当夜の行動。story から secret に関わる部分を伏せるか cover の言い逃れに置き換えた版。それ以外は story と同じ事実。時刻つき、本人の視点、400字以内）と nervous（触れられると落ち着かなくなる話題。何を隠しているかは書かない。30字以内）を書いてください。\n\n' + JSON.stringify(c.suspects),
    schema: S, effort: 'low', tag: 'addtold',
  });
  for (const it of r.out.items) Object.assign(c.suspects.find((s) => s.id === it.id), { told: it.told, nervous: it.nervous });
  fs.writeFileSync(p, JSON.stringify(c, null, 2));
  console.log(r.out.items.map((x) => x.id + ' ' + x.told.slice(0, 60)).join('\n'), r.usd);
})();
