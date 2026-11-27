// 手で1手ずつ遊ぶためのCLI。状態は data/cli_state.json に保存。真相は表示しない
// node scripts_play.js new ["希望"] | load <id> | look | search <p1> | ask <s1> "<質問>" [e1] | accuse <s1> "<方法>" "<動機>"
const fs = require('fs');
const path = require('path');
const engine = require('./src/engine');
const SF = path.join(engine.DATA, 'cli_state.json');
if (fs.existsSync(SF)) {
  const s = JSON.parse(fs.readFileSync(SF, 'utf8'));
  if (s.caseId) { engine.loadCase(s.caseId); Object.assign(engine.state, s); }
}
const save = () => fs.writeFileSync(SF, JSON.stringify(engine.state));
function look(v) {
  console.log(`# ${v.title}（${v.id}）\n${v.place}\n\n${v.intro}\n`);
  for (const s of v.suspects) console.log(`- ${s.id} ${s.name}（${s.role}）${s.profile}`);
  console.log('\n場所：' + v.places.map((p) => `${p.id} ${p.name}${p.searched ? '✓' : ''}`).join(' / '));
  if (v.found.length) console.log('証拠：' + v.found.map((e) => `${e.id} ${e.name}`).join(' / '));
}
(async () => {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === 'new') {
    const v = await engine.newCase(a || '');
    look(v);
    console.log(`\n(${v.sec.toFixed(0)}秒 $${v.usd.toFixed(3)} 累計$${v.spent.toFixed(3)} 不備${v.problems.length}${v.problems.length ? '：' + v.problems.join('、') : ''})`);
  } else if (cmd === 'load') {
    look(engine.loadCase(a));
  } else if (cmd === 'look') {
    look(engine.publicView());
  } else if (cmd === 'search') {
    const r = engine.search(a);
    console.log(`${r.place}：${r.look}`);
    for (const e of r.evidence) console.log(`  ★ ${e.id} ${e.name}：${e.text}`);
  } else if (cmd === 'ask') {
    const t = engine.ask(a, b, c || '');
    const r = await t;
    console.log(`${r.a}\n(手元 ${r.sec.toFixed(1)}秒)`);
  } else if (cmd === 'accuse') {
    const r = await engine.accuse(a, b, c);
    console.log(JSON.stringify({ ...r, truth: undefined }, null, 2));
  }
  save();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
