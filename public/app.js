const $ = id => document.getElementById(id);
const KINDS = [['all', '전체'], ['kr', '국내 뉴스'], ['world', '해외 뉴스'], ['sns', 'SNS'], ['video', '유튜브']];
const PAGE = 40;
const state = { company: 'all', kind: 'all', q: '', limit: PAGE, orig: false };
const STATIC = 'static' in document.documentElement.dataset; // 공개용 사이트: 서버가 없어 보기만 된다
let data = null, pending = null, editing = null;

// 외부에서 온 글은 모두 textContent로만 넣는다
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'color') n.style.setProperty('--c', v);
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  n.append(...kids.filter(k => k != null && k !== false));
  return n;
}
const out = (href, ...kids) => el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, ...kids);
const langOf = t => /[가-힣]/.test(t) ? null : 'en';
const shown = it => (!state.orig && it.ko) || it.title;
const tip = it => !state.orig && it.ko ? it.title : null; // 번역된 제목에 마우스를 올리면 원문을 보여준다
const company = id => data.companies.find(c => c.id === id);

function ago(t) {
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  if (m < 1440) return `${Math.floor(m / 60)}시간 전`;
  if (m < 10080) return `${Math.floor(m / 1440)}일 전`;
  return new Date(t).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' });
}
const time = t => el('time', { datetime: new Date(t).toISOString(), title: new Date(t).toLocaleString('ko-KR') }, ago(t));
const badges = it => it.companies.map(company).filter(Boolean).map(c => el('b', { color: c.color }, c.name));
function photo(src) {
  const i = el('img', { src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  i.addEventListener('error', () => i.remove());
  return i;
}

/* ---------- 글 모양 ---------- */
const newsItem = it => el('li', {},
  el('div', { class: 'item' },
    el('div', {},
      el('h3', { lang: langOf(shown(it)), title: tip(it) }, out(it.link, shown(it))),
      el('div', { class: 'meta' }, ...badges(it), el('span', {}, it.source), time(it.time))),
    it.image && photo(it.image)),
  it.more.length > 0 && el('details', {},
    el('summary', {}, `같은 소식 ${it.more.length}건`),
    el('ul', {}, ...it.more.map(m => el('li', { lang: langOf(shown(m)), title: tip(m) }, out(m.link, shown(m)), el('span', { lang: 'ko' }, m.source))))));

const postItem = it => el('article', { class: 'post' },
  el('div', { class: 'who' }, el('strong', {}, it.source.startsWith('@') ? it.source : 'X 게시글'), el('span', {}, it.platform)),
  el('p', { lang: langOf(shown(it)), title: tip(it) }, out(it.link, shown(it))),
  el('div', { class: 'meta' }, ...badges(it), time(it.time)));

const videoItem = it => el('article', { class: 'video' },
  out(it.link, it.image ? photo(it.image) : '', el('h3', { lang: langOf(shown(it)), title: tip(it) }, shown(it))),
  el('div', { class: 'meta' }, el('span', {}, it.source), time(it.time)));

/* ---------- 화면 ---------- */
function matches() {
  const q = state.q.toLowerCase();
  return data.items.filter(i => (state.company === 'all' || i.companies.includes(state.company)) &&
    (!q || [i, ...i.more].some(x => `${x.title} ${x.ko ?? ''} ${x.source}`.toLowerCase().includes(q))));
}
const loading = () => data.sources.some(s => !s.lastOk && !s.error);
const empty = what => el('p', { class: 'empty' }, state.q ? `"${state.q}"에 맞는 ${what} 없습니다.` : loading() ? '처음 모으는 중입니다. 1~3분 안에 채워집니다.' : `최근 ${what} 없습니다.`);
const head = (title, kind) => el('div', { class: 'sec-head' }, el('h2', {}, title),
  kind && el('button', { type: 'button', 'aria-label': `${title} 모두 보기`, onclick: () => setKind(kind) }, '모두 보기'));
const moreBtn = total => total > state.limit && el('button', { class: 'morebtn', type: 'button', onclick: () => { state.limit += PAGE; renderMain(); } }, '더 보기');

const onePerChannel = v => v.filter((x, i) => v.findIndex(y => y.source === x.source) === i);

function renderMain() {
  const all = matches(), of = k => all.filter(i => i.kind === k), main = $('main');
  const { kind, limit } = state;
  if (kind === 'all') {
    const news = all.filter(i => i.kind === 'kr' || i.kind === 'world'), sns = of('sns'), vids = of('video');
    main.replaceChildren(
      el('section', {}, head('유튜브', 'video'), vids.length ? el('div', { class: 'videos strip' }, ...onePerChannel(vids).slice(0, 5).map(videoItem)) : empty('영상이')),
      el('div', { class: 'cols' },
        el('section', {}, head('뉴스'), news.length ? el('ul', { class: 'news' }, ...news.slice(0, limit).map(newsItem)) : empty('뉴스가'), moreBtn(news.length) || ''),
        el('section', {}, head('SNS', 'sns'), sns.length ? el('div', { class: 'sns' }, ...sns.slice(0, Math.round(limit / 2)).map(postItem)) : empty('글이'))));
    return;
  }
  const rows = of(kind), page = rows.slice(0, limit);
  const body = !rows.length ? empty(kind === 'video' ? '영상이' : kind === 'sns' ? '글이' : '뉴스가')
    : kind === 'sns' ? el('div', { class: 'sns full' }, ...page.map(postItem))
    : kind === 'video' ? el('div', { class: 'videos' }, ...page.map(videoItem))
    : el('ul', { class: 'news' }, ...page.map(newsItem));
  main.replaceChildren(el('section', {}, head(KINDS.find(k => k[0] === kind)[1]), body, moreBtn(rows.length) || ''));
}

function renderLead() {
  const recent = matches().filter(i => i.more && (i.kind === 'kr' || i.kind === 'world') && Date.now() - i.time < 2 * 864e5);
  const korean = recent.filter(i => i.kind === 'kr');
  const top = (korean.length ? korean : recent).sort((a, b) => b.more.length - a.more.length)[0];
  $('lead').replaceChildren(...(top ? [
    el('span', {}, top.more.length ? `최근 이틀 ${korean.length ? '국내에서 ' : ''}가장 많이 보도된 소식, ${top.more.length + 1}건` : '방금 들어온 소식'),
    Object.assign(out(top.link, shown(top)), { lang: langOf(shown(top)) ?? 'ko' })] : []));
}

function renderBar() {
  const chip = (id, name, color) => el('div', { class: 'chip' + (state.company === id ? ' on' : ''), color },
    el('button', { type: 'button', 'aria-pressed': String(state.company === id), onclick: () => { Object.assign(state, { company: id, limit: PAGE }); render(); } }, name),
    !STATIC && id !== 'all' && state.company === id && el('button', { type: 'button', class: 'edit', 'aria-label': `${name} 편집`, onclick: () => openDialog(company(id)) }, '편집'));
  $('companies').replaceChildren(chip('all', '전체'), ...data.companies.map(c => chip(c.id, c.name, c.color)));
  $('kinds').replaceChildren(...KINDS.map(([id, label]) => el('button', { type: 'button', 'aria-pressed': String(state.kind === id), onclick: () => setKind(id) }, label)));
}

const stamp = t => new Date(t).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function renderUpdated() {
  const s = data.status, next = new Date(s.next).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  const doing = s.running && `지금 업데이트 중 (${s.done}/${s.total})`;
  $('updated').replaceChildren(...(s.updatedAt
    ? [el('strong', {}, `${stamp(s.updatedAt)} 업데이트`), ', ' + (doing || (!STATIC ? `다음은 ${next}` : s.next > Date.now() ? `다음은 ${next}쯤` : '다음 업데이트를 기다리는 중'))]
    : [el('strong', {}, doing || '첫 업데이트 준비 중')]));
}

function renderFoot() {
  renderUpdated();
  const bad = data.sources.filter(s => s.error).length;
  $('status').textContent = `3시간마다 업데이트합니다. 소스 ${data.sources.length}곳${bad ? ` 중 ${bad}곳 대기 또는 오류` : ''}. 영문 제목은 구글 번역입니다.`;
  const label = { x: 'X', bluesky: 'Bluesky', youtube: 'YouTube', feed: 'RSS', 'news-ko': '', 'news-en': '' };
  $('sources').replaceChildren(...data.sources.map(s => el('li', {}, `${s.name} ${label[s.type]} `, s.error ? el('em', {}, s.error) : s.lastOk ? ago(s.lastOk) : '대기 중')));
}

function render() { renderBar(); renderLead(); renderMain(); renderFoot(); }

function setKind(kind) {
  Object.assign(state, { kind, limit: PAGE });
  renderBar(); renderMain();
  const top = $('main').offsetTop - document.querySelector('.bar').offsetHeight;
  if (scrollY > top) scrollTo({ top });
}

/* ---------- 새 글 받기 ---------- */
async function api(url, method = 'GET', body) {
  let r;
  try { r = await fetch(url, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }); }
  catch { throw new Error('서버에 연결하지 못했습니다. start.cmd가 켜져 있는지 확인해 주세요.'); }
  const j = await r.json();
  if (!r.ok) throw new Error(j.error);
  return j;
}
function apply(next) {
  data = next; pending = null; $('fresh').hidden = true;
  if (state.company !== 'all' && !company(state.company)) state.company = 'all';
  render();
}
async function published() {
  const r = await fetch('feed.json', { cache: 'no-cache' }).catch(() => null);
  if (!r?.ok) throw new Error('소식을 불러오지 못했습니다. 잠시 뒤 새로고침해 주세요.');
  const next = await r.json();
  return next.version === (pending ?? data)?.version ? { same: true } : next;
}
async function poll(force) {
  try {
    const next = STATIC ? await published() : await api(`/api/feed?v=${force ? -1 : (pending ?? data)?.version ?? -1}`);
    if (next.same) { renderFoot(); return; }
    if (!data || force) return apply(next);
    const seen = new Set(data.items.flatMap(i => [i, ...i.more].map(x => x.link)));
    const fresh = next.items.filter(i => !seen.has(i.link)).length;
    // 처음 채워지는 동안이나 맨 위에 있을 때는 바로 보여주고, 읽는 중이면 버튼으로 알린다
    if (scrollY < 80 || (!state.q && matches().length < 30)) return apply(next);
    if (!fresh) return next.items.length === data.items.length && next.version !== data.version ? apply(next) : (Object.assign(data, { sources: next.sources, status: next.status }), renderFoot());
    pending = next; Object.assign(data, { sources: next.sources, status: next.status }); renderFoot();
    if (fresh) { $('fresh').textContent = `새 소식 ${fresh}건 보기`; $('fresh').hidden = false; }
  } catch (e) {
    $('status').textContent = e.message;
    if (!data) $('main').replaceChildren(el('p', { class: 'empty' }, e.message));
  }
}
async function loop() {
  await poll();
  setTimeout(loop, STATIC ? 300_000 : data?.status.running ? 8000 : 45000);
}

/* ---------- 회사 추가·편집 ---------- */
const form = $('form');
const FIELDS = { x: c => c.x.map(x => '@' + x.handle), youtube: c => c.youtube.map(y => y.name), feeds: c => c.feeds.map(f => f.url), keywords: c => c.keywords };
function openDialog(c) {
  editing = c ?? null;
  form.reset(); $('error').textContent = '';
  $('dialog-title').textContent = c ? `${c.name} 편집` : '회사 추가';
  $('remove').hidden = !c; $('remove').textContent = '회사 삭제'; delete $('remove').dataset.sure;
  if (c) {
    form.name.value = c.name; form.nameEn.value = c.nameEn;
    for (const [k, f] of Object.entries(FIELDS)) form[k].value = f(c).join('\n');
  }
  $('dialog').showModal();
}
async function submit(method, body) {
  const buttons = form.querySelectorAll('button');
  buttons.forEach(b => b.disabled = true);
  $('error').textContent = '';
  try {
    await api('/api/companies' + (editing ? `/${editing.id}` : ''), method, body);
    $('dialog').close();
    await poll(true);
    if (method === 'POST') { state.company = data.companies.at(-1).id; state.kind = 'all'; render(); }
    loopSoon();
  } catch (e) { $('error').textContent = e.message; }
  buttons.forEach(b => b.disabled = false);
}
const loopSoon = () => [4, 10, 20, 35].forEach(s => setTimeout(poll, s * 1000));
form.addEventListener('submit', e => {
  e.preventDefault();
  const body = { name: form.elements.name.value, nameEn: form.nameEn.value };
  for (const k of Object.keys(FIELDS)) body[k] = form[k].value.split('\n').map(s => s.trim()).filter(Boolean);
  submit(editing ? 'PUT' : 'POST', body);
});
$('remove').addEventListener('click', e => {
  if (!e.target.dataset.sure) { e.target.dataset.sure = '1'; e.target.textContent = '한 번 더 누르면 삭제'; return; }
  submit('DELETE');
});
$('cancel').addEventListener('click', () => $('dialog').close());
$('add').addEventListener('click', () => openDialog());
$('fresh').addEventListener('click', () => { apply(pending); scrollTo({ top: $('main').offsetTop - document.querySelector('.bar').offsetHeight }); });
$('refresh').addEventListener('click', async e => {
  e.target.disabled = true;
  try { await api('/api/refresh', 'POST'); await poll(); loopSoon(); } catch (err) { $('status').textContent = err.message; }
  setTimeout(() => e.target.disabled = false, 10_000);
});
$('orig').addEventListener('click', e => {
  state.orig = !state.orig;
  e.target.setAttribute('aria-pressed', state.orig); e.target.textContent = state.orig ? '번역 보기' : '원문 보기';
  if (data) { renderLead(); renderMain(); }
});
if (STATIC) for (const id of ['add', 'refresh']) $(id).hidden = true;
let typing;
$('search').addEventListener('input', e => { clearTimeout(typing); typing = setTimeout(() => { state.q = e.target.value.trim(); state.limit = PAGE; if (data) renderMain(); }, 150); });

loop();
