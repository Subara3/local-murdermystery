const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let info = {};
let view = null; // 画面に出してよい部分だけ（真相・ハンドアウトは来ない）
let current = ''; // 話を聞いている容疑者
let fresh = new Set(); // いま見つけたばかりの証拠

async function call(fn, ...a) {
  const r = await window.game[fn](...a);
  if (!r.ok) throw new Error(r.error);
  return r.data;
}
function stat() {
  $('stat').textContent = info.hasKey
    ? `容疑者：${info.local || ''}（手元）　事件と採点：${info.cloud || ''}（クラウド）　$${(info.spent || 0).toFixed(3)} / $${info.budget ?? ''}`
    : `容疑者：${info.local || ''}（手元）　APIキーなし：同梱の事件で遊べます（採点の代わりに解決編）`;
  $('newcase').disabled = !info.hasKey;
  $('hint').disabled = !info.hasKey;
  $('newcase').title = info.hasKey ? '' : '新しい事件を書くにはClaudeのAPIキーが要ります';
}
async function refreshInfo(selectId) {
  info = await call('info');
  $('cases').innerHTML = '<option value="">事件を選ぶ</option>' + info.cases.map((c) => `<option value="${esc(c.id)}">${esc(c.title)}</option>`).join('');
  if (selectId) $('cases').value = selectId;
  stat();
}

function renderLeft() {
  const v = view;
  $('left').innerHTML = `
    <h2>${esc(v.place)}</h2>
    <div class="intro">${esc(v.intro)}</div>
    <h2>調べる</h2>
    <div class="places">${v.places.map((p) => `<button data-place="${esc(p.id)}" class="${p.searched ? 'done' : ''}">${esc(p.name)}</button>`).join('')}</div>
    <div id="look"></div>
    <h2>見つけた証拠（${v.found.length}）</h2>
    ${v.found.map((e) => `<div class="ev ${fresh.has(e.id) ? 'new' : ''}"><b>${esc(e.name)}</b>${esc(e.text)}</div>`).join('') || '<div class="meta">まだありません</div>'}`;
  for (const b of $('left').querySelectorAll('[data-place]')) b.onclick = () => search(b.dataset.place);
}

function renderCenter() {
  const v = view;
  const s = v.suspects.find((x) => x.id === current) || v.suspects[0];
  current = s.id;
  const talk = v.talks[s.id] || [];
  $('center').innerHTML = `
    <div class="tabs">${v.suspects.map((x) => `<button class="tab ${x.id === current ? 'on' : ''}" data-s="${esc(x.id)}">${esc(x.name)}</button>`).join('')}</div>
    <div class="who"><b>${esc(s.name)}</b>（${esc(s.role)}）<br>${esc(s.profile)}</div>
    <div class="talk" id="talk">${talk.map(turnHtml).join('') || '<div class="meta">まだ話を聞いていません。</div>'}</div>
    <div class="askbar">
      <select id="show"><option value="">証拠は見せない</option>${v.found.map((e) => `<option value="${esc(e.id)}">見せる：${esc(e.name)}</option>`).join('')}</select>
      <input type="text" id="q" placeholder="${esc(s.name)}に聞く（例：21時40分ごろ、どこにいた？）" autocomplete="off">
      <button class="primary" id="go">聞く</button>
    </div>`;
  for (const b of $('center').querySelectorAll('[data-s]')) b.onclick = () => { current = b.dataset.s; renderCenter(); };
  $('go').onclick = ask;
  $('q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) ask(); });
  $('center').scrollTop = $('center').scrollHeight;
}
function turnHtml(t) {
  const ev = t.shown && view.found.find((e) => e.id === t.shown);
  return `<div class="q">${ev ? `<span class="shown">${esc(ev.name)}</span>` : ''}${esc(t.q)}</div><div class="a">${esc(t.a)}</div><div class="meta">手元 ${t.sec.toFixed(1)}秒</div>`;
}

function renderRight() {
  const v = view;
  if (v.verdict) return renderVerdict(v.verdict);
  $('right').innerHTML = `
    <div class="accuse">
      <h2>推理を出す</h2>
      <div class="meta">${info.hasKey ? '出すとクラウドが真相と突き合わせて採点します。' : '出すと解決編が出ます（APIキーがないので採点はしません）。'}出したあとは聞き込みできません。</div>
      <label>犯人は</label>
      <select id="who">${v.suspects.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select>
      <label>どうやって</label><textarea id="how"></textarea>
      <label>なぜ</label><textarea id="why"></textarea>
      <p><button class="primary" id="acc">この推理で出す</button></p>
      <div id="accmsg"></div>
    </div>`;
  $('acc').onclick = accuse;
}
function renderVerdict(r) {
  const name = (id) => view.suspects.find((s) => s.id === id)?.name || id;
  $('right').innerHTML = `
    <div class="verdict">
      <h2>結果</h2>
      <div class="big ${r.culprit_ok ? 'ok' : 'ng'}">${r.culprit_ok ? '犯人は当たり' : '犯人は外れ'}</div>
      <div class="meta">${r.how == null ? '' : `方法 ${r.how}/2　動機 ${r.why}/2　`}犯人は ${esc(r.culpritName)}</div>
      <h2>講評</h2>${esc(r.review)}
      <h2>解決編</h2>${esc(r.truth.solution)}
      ${r.how == null ? '' : `<h2>容疑者を演じた手元のモデルの点検（${r.unfair.length}件）</h2>`}
      ${r.how == null ? '' : r.unfair.map((u) => `<div class="unfair">${esc(name(u.suspect))}・${esc(u.kind)}<br>「${esc(u.said)}」<br>${esc(u.note)}</div>`).join('') || '<div class="meta">問題は見つかりませんでした</div>'}
    </div>`;
}
function renderAll() {
  $('title').textContent = view.title;
  renderLeft(); renderCenter(); renderRight();
}

async function loadCase(id) {
  if (!id) return;
  try {
    view = await call('loadCase', id);
    fresh = new Set(); current = '';
    renderAll();
  } catch (e) { $('left').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
async function search(pid) {
  try {
    const r = await call('search', pid);
    view = { ...r.view, talks: view.talks };
    fresh = new Set(r.evidence.map((e) => e.id));
    renderLeft();
    $('look').innerHTML = `<div class="look">${esc(r.place)}：${esc(r.look)}${r.evidence.length ? '' : '（新しい証拠はない）'}</div>`;
    const keep = $('q')?.value || '';
    renderCenter(); $('q').value = keep;
  } catch (e) { $('look').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}
async function ask() {
  const q = $('q').value.trim();
  if (!q) return;
  const ev = $('show').value;
  $('go').disabled = true; $('q').disabled = true;
  const w = document.createElement('div');
  w.className = 'wait'; w.textContent = '考えています……';
  $('talk').appendChild(w);
  $('center').scrollTop = $('center').scrollHeight;
  try {
    const t = await call('ask', current, q, ev);
    (view.talks[current] ||= []).push(t);
    renderCenter();
    $('q').focus();
  } catch (e) {
    w.className = 'err'; w.textContent = e.message;
    $('go').disabled = false; $('q').disabled = false;
  }
}
async function accuse() {
  $('acc').disabled = true;
  $('accmsg').innerHTML = '<div class="wait">クラウドが採点しています……</div>';
  try {
    const r = await call('accuse', $('who').value, $('how').value, $('why').value);
    view.verdict = r;
    info.spent = r.spent; stat();
    renderVerdict(r);
  } catch (e) {
    $('accmsg').innerHTML = `<div class="err">${esc(e.message)}</div>`;
    $('acc').disabled = false;
  }
}

$('cases').onchange = (e) => loadCase(e.target.value);
$('newcase').onclick = async () => {
  $('newcase').disabled = true;
  $('left').innerHTML = '<div class="wait">クラウドが事件を書いています（2〜3分）……</div>';
  $('center').innerHTML = ''; $('right').innerHTML = '';
  try {
    const r = await call('newCase', $('hint').value.trim());
    await refreshInfo(r.id);
    view = r; fresh = new Set(); current = '';
    renderAll();
  } catch (e) { $('left').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
  $('newcase').disabled = false;
};

refreshInfo();

// 撮影用（DEMO=play）：いちばん古い事件で、調べる→聞く→証拠を見せる→撮って終わる
window.game.on('demo', async (kind) => {
  await sleep(500);
  const id = info.cases[info.cases.length - 1].id;
  $('cases').value = id; await loadCase(id);
  const steps = JSON.parse(kind.startsWith('{') ? kind : '{}');
  for (const p of steps.search || []) { await search(p); await sleep(200); }
  for (const [sid, q, ev] of steps.ask || []) {
    current = sid; renderCenter();
    $('q').value = q; if (ev) $('show').value = ev;
    await ask(); await sleep(200);
  }
  if (steps.accuse) {
    $('who').value = steps.accuse[0]; $('how').value = steps.accuse[1]; $('why').value = steps.accuse[2];
    await accuse();
  }
  await sleep(500);
  await window.game.shot(steps.shot || 'demo_play');
  window.game.quit();
});
