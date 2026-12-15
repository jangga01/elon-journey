// 일론과 함께 하는 여정 서버: 소스를 주기적으로 수집해 저장하고, 화면과 API를 제공한다. 외부 패키지 없음.
import http from 'node:http';
import { readFile, writeFile, rename, mkdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4600;
const CONFIG = path.join(ROOT, 'companies.json');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const STORE = path.join(DATA, 'items.json');
const STATE = path.join(DATA, 'state.json');
const MIN = 60_000;
const EVERY = 180 * MIN; // 업데이트 주기: 3시간
const KEEP_DAYS = 14;
const MAX_ITEMS = 5000;
const UA = 'Mozilla/5.0 (compatible; StarFeed/1.0; personal news reader)';
const COLORS = ['#ffc46b', '#86e0b4', '#c9a7ff', '#7fdcea', '#ffa3d1', '#d3de78'];

let companies = [];
let items = new Map();
let sources = new Map();
let version = 0;
let cache = null;
let round = { start: 0, updatedAt: 0, running: false }; // 한 회차에 모든 소스를 한 번씩 받는다
let savedSources = {};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const httpUrl = u => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; } };

/* ---------- 저장 ---------- */
async function readJson(file, fallback) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  return JSON.parse(text.replace(/^﻿/, ''));
}
async function writeJson(file, value, indent) {
  await writeFile(file + '.tmp', JSON.stringify(value, null, indent), 'utf8');
  await rename(file + '.tmp', file);
}
let saveTimer;
function changed() {
  version++; cache = null;
  saveTimer ??= setTimeout(() => {
    saveTimer = null;
    Promise.all([
      writeJson(STORE, [...items.values()]),
      writeJson(STATE, { round, sources: Object.fromEntries([...sources].map(([k, s]) => [k, pick(s)])) })
    ]).catch(e => console.error('저장 실패:', e.message));
  }, 3000);
}

/* ---------- 소스 목록 ---------- */
const gnews = (q, ko) => 'https://news.google.com/rss/search?q=' + encodeURIComponent(`${q} when:7d`) +
  (ko ? '&hl=ko&gl=KR&ceid=KR:ko' : '&hl=en-US&gl=US&ceid=US:en');

function rebuildSources() {
  const next = new Map();
  for (const c of companies) {
    const add = (type, url, name, onlyRelated) => {
      const key = `${type}|${url}`;
      const s = next.get(key) ?? { key, type, url, name, subs: [], done: 0, lastOk: 0, tries: 0, retryAt: 0, error: '', ...pick(sources.get(key) ?? savedSources[key]) };
      if (!s.subs.some(x => x.company === c.id)) s.subs.push({ company: c.id, keywords: onlyRelated ? c.keywords : null });
      next.set(key, s);
    };
    for (const q of c.newsKo ?? []) add('news-ko', gnews(q, true), `구글 뉴스 국내 · ${c.name}`);
    for (const q of c.newsEn ?? []) add('news-en', gnews(q, false), `구글 뉴스 해외 · ${c.name}`);
    for (const f of c.feeds ?? []) add('feed', f.url, f.name, f.onlyRelated);
    for (const x of c.x ?? []) add('x', gnews(`site:x.com/${x.handle}`, false), `@${x.handle}`, x.onlyRelated);
    for (const b of c.bluesky ?? []) add('bluesky', 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?filter=posts_no_replies&limit=40&actor=' + encodeURIComponent(b.handle), `@${b.handle}`, b.onlyRelated);
    for (const y of c.youtube ?? []) add('youtube', `https://www.youtube.com/feeds/videos.xml?channel_id=${y.id}`, y.name, y.onlyRelated);
  }
  // 구독 회사가 새로 생긴 소스는 바로 다시 받는다
  for (const [k, s] of next) {
    const before = sources.get(k);
    if (before && s.subs.some(x => !before.subs.some(y => y.company === x.company))) s.done = 0;
  }
  sources = next;
  // 더 이상 구독하지 않는 소스의 글을 정리한다
  for (const [id, it] of items) {
    it.tags = it.tags.filter(t => sources.get(t.s)?.subs.some(x => x.company === t.c));
    if (!it.tags.length) items.delete(id);
  }
  changed();
}
const pick = s => s ? { done: s.done, lastOk: s.lastOk, tries: s.tries, retryAt: s.retryAt, error: s.error } : {};

/* ---------- 파싱 ---------- */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
const decode = s => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
});
const inner = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
  if (!m) return '';
  const cd = m[1].match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return cd ? cd[1] : decode(m[1]);
};
const plain = html => decode(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (xml, re) => { const m = xml.match(re); return m ? httpUrl(decode(m[1])) : ''; };

function parseXml(xml, src) {
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new Error('RSS 형식이 아닙니다');
  const google = src.url.startsWith('https://news.google.com/');
  return [...xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map(([, , x]) => {
    let title = plain(inner(x, 'title'));
    const link = httpUrl(plain(inner(x, 'link'))) || attr(x, /<link[^>]*href="([^"]+)"/i);
    const time = Date.parse(inner(x, 'pubDate') || inner(x, 'published') || inner(x, 'updated') || inner(x, 'dc:date'));
    let source = src.name, kind = 'world', platform = '', image = '', summary = '';
    if (google) {
      source = plain(inner(x, 'source')) || 'Google 뉴스';
      if (title.endsWith(` - ${source}`)) title = title.slice(0, -source.length - 3).trim();
      if (src.type === 'news-ko') kind = 'kr';
      if (src.type === 'x') { kind = 'sns'; platform = 'X'; source = src.name; }
      else if (/^(X|x\.com)$/.test(source)) { kind = 'sns'; platform = 'X'; }
    } else if (src.type === 'youtube') {
      kind = 'video'; platform = 'YouTube';
      const id = plain(inner(x, 'yt:videoId'));
      image = /^[\w-]{11}$/.test(id) ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : '';
    } else {
      const body = inner(x, 'description') || inner(x, 'summary') || inner(x, 'content:encoded') || inner(x, 'content');
      summary = plain(body).slice(0, 220);
      if (/[가-힣]/.test(title)) kind = 'kr';
      image = attr(x, /<media:(?:content|thumbnail)[^>]*url="([^"]+)"/i) || attr(x, /<enclosure[^>]*url="([^"]+)"[^>]*type="image/i) ||
        attr(inner(x, 'content:encoded') || body, /<img[^>]*src="([^"]+)"/i);
    }
    return { title, link, time, source, kind, platform, image, summary };
  });
}

function parseBluesky(text, src) {
  return JSON.parse(text).feed.filter(f => !f.reason).map(({ post }) => {
    const e = post.embed ?? {};
    const url = `https://bsky.app/profile/${post.author.handle}/post/${post.uri.split('/').pop()}`;
    return {
      title: String(post.record.text || e.external?.title || '').trim(), link: url, time: Date.parse(post.record.createdAt),
      source: src.name, kind: 'sns', platform: 'Bluesky', image: httpUrl(e.images?.[0]?.thumb ?? e.external?.thumb ?? ''), summary: ''
    };
  });
}

const related = (text, keywords) => keywords.some(k => /^[\x00-\x7f]+$/.test(k)
  ? new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|['’]s)?($|[^a-z0-9])`, 'i').test(text)
  : text.includes(k));

/* ---------- 수집 ---------- */
async function get(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'ko,en;q=0.8' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) { const e = new Error(r.status === 429 ? '요청이 많아 잠시 대기 중' : `응답 오류 ${r.status}`); e.status = r.status; throw e; }
  return r.text();
}

// 같은 X 글이 주소만 다르게 두 번 들어오는 일이 있어, 긴 글은 본문으로 구분한다
const idOf = f => createHash('sha1').update(
  f.platform === 'X' && f.title.length > 25 ? `X|${f.title}` : f.kind === 'sns' || f.kind === 'video' ? f.link : `${f.title}|${f.source}`).digest('hex').slice(0, 14);

async function collect(src) {
  const text = await get(src.url);
  const current = sources.get(src.key);
  if (current !== src) { if (current) current.done = 0; return; } // 받는 동안 설정이 바뀌면 새 설정으로 다시 받는다
  const found = src.type === 'bluesky' ? parseBluesky(text, src) : parseXml(text, src);
  const oldest = Date.now() - KEEP_DAYS * 864e5;
  let dirty = false;
  for (const f of found) {
    if (!f.title || !f.link || !(f.time > oldest)) continue;
    f.time = Math.min(f.time, Date.now());
    const tags = src.subs.filter(s => !s.keywords || related(`${f.title} ${f.summary}`, s.keywords)).map(s => ({ s: src.key, c: s.company }));
    if (!tags.length) continue;
    const id = idOf(f);
    const old = items.get(id);
    if (!old) { items.set(id, { id, ...f, tags }); dirty = true; continue; }
    if (f.platform === 'X' && f.source.startsWith('@') && !old.source.startsWith('@')) { old.source = f.source; dirty = true; }
    if (old.title !== f.title) { old.title = f.title; delete old.ko; dirty = true; }
    for (const t of tags) if (!old.tags.some(o => o.s === t.s && o.c === t.c)) { old.tags.push(t); dirty = true; }
  }
  src.lastOk = Date.now(); src.error = ''; src.done = round.start;
  if (dirty) {
    for (const [id, it] of items) if (it.time < oldest) items.delete(id);
    if (items.size > MAX_ITEMS) items = new Map([...items.values()].sort((a, b) => b.time - a.time).slice(0, MAX_ITEMS).map(i => [i.id, i]));
    changed();
  } else changed();
}

const isGoogle = s => s.url.startsWith('https://news.google.com/');
const ORDER = { 'news-ko': 0, 'news-en': 1 };
const pending = () => [...sources.values()].filter(s => s.done !== round.start);

function startRound() {
  round = { ...round, start: Date.now(), running: true };
  for (const s of sources.values()) Object.assign(s, { tries: 0, retryAt: 0 });
  changed();
}
function clock() {
  if (Date.now() - round.start >= EVERY) startRound();
  if (round.running && !pending().length) { round.running = false; round.updatedAt = Date.now(); changed(); }
}

// 구글은 빠르게 연속 요청하면 막으므로 전용 줄에서 천천히 하나씩 받는다
async function lane(mine, gap) {
  for (;;) {
    const due = pending().filter(s => mine(s) && Date.now() >= s.retryAt).sort((a, b) => (ORDER[a.type] ?? 2) - (ORDER[b.type] ?? 2) || a.tries - b.tries)[0];
    if (!due) { await sleep(1500); continue; }
    let wait = gap;
    const start = round.start;
    try { await collect(due); }
    catch (e) {
      due.error = e.name === 'TimeoutError' ? '응답 시간 초과' : e.message;
      due.tries++;
      const limited = e.status === 429;
      if (due.tries >= (limited ? 6 : 3)) due.done = start; // 이번 회차는 포기하고 다음 회차에 다시 받는다
      else if (!limited) due.retryAt = Date.now() + 2 * MIN;
      if (limited) wait = Math.min(30_000 * 2 ** (due.tries - 1), 5 * MIN);
      changed();
    }
    await sleep(wait);
  }
}

/* ---------- 한글 번역 ---------- */
const NAMES = [['Elon Musk', '일론 머스크'], ['Musk', '머스크'], ['Tesla', '테슬라'], ['SpaceX', '스페이스X'], ['Starship', '스타십'], ['Starlink', '스타링크'], ['Cybercab', '사이버캡'],
  ['Cybertruck', '사이버트럭'], ['Robotaxi', '로보택시'], ['Super Heavy', '슈퍼 헤비'], ['Falcon 9', '팰컨 9'], ['Falcon Heavy', '팰컨 헤비'], ['Optimus', '옵티머스'], ['Starbase', '스타베이스']]
  .map(([en, ko]) => [new RegExp(`(?<![\\w@#/.-])${en}(?![\\w/]|\\.\\w)`, 'gi'), ko]);
const hangul = t => /[가-힣]/.test(t);

const missed = (title, ko) => !hangul(ko) && /[a-z]{3}/i.test(title);
const polish = t => NAMES.reduce((s, [re, ko]) => s.replace(re, ko), t.replace(/[\u200b\u200c\ufeff]/g, '').trim());

async function translate(titles, from = 'auto') {
  const body = new URLSearchParams();
  for (const t of titles) body.append('q', t);
  const r = await fetch('https://translate.googleapis.com/translate_a/t?client=gtx&tl=ko&format=text&sl=' + from, { method: 'POST', body, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`응답 오류 ${r.status}`);
  const rows = await r.json();
  if (!Array.isArray(rows) || rows.length !== titles.length) throw new Error('번역 결과 형식이 다릅니다');
  return rows.map(x => String(Array.isArray(x) ? x[0] : x));
}
async function translator() {
  let wait = MIN;
  for (;;) {
    const batch = [...items.values()].filter(i => !i.ko && !hangul(i.title)).sort((a, b) => b.time - a.time).slice(0, 25);
    if (!batch.length) { await sleep(3000); continue; }
    const titles = batch.map(i => i.title);
    try {
      const out = await translate(titles);
      // 언어를 잘못 알아채 영문 그대로 돌아온 제목은 영어로 지정해 한 번 더 번역한다
      const again = titles.map((_, n) => n).filter(n => missed(titles[n], out[n]));
      if (again.length) (await translate(again.map(n => titles[n]), 'en')).forEach((ko, k) => { out[again[k]] = ko; });
      batch.forEach((i, n) => { if (i.title === titles[n]) i.ko = polish(out[n]) || titles[n]; });
      wait = MIN; changed();
      await sleep(1500);
    } catch (e) {
      console.error('번역 실패, 잠시 뒤 다시 시도:', e.message);
      await sleep(wait); wait = Math.min(wait * 2, 30 * MIN);
    }
  }
}

/* ---------- 같은 소식 묶기 ---------- */
const STOP = new Set('the a an of to in on for and as is at by with its it from after over s will be are'.split(' '));
function tokens(title, ko) {
  const t = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!ko) return new Set(t.split(' ').filter(w => w && !STOP.has(w)));
  const s = t.replace(/ /g, ''); const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}
function similar(a, b, ko) {
  let n = 0; for (const x of a) if (b.has(x)) n++;
  return n >= 4 && n / (a.size + b.size - n) >= (ko ? 0.34 : 0.4);
}
function feed() {
  if (cache) return cache;
  const out = [], leads = [];
  for (const it of [...items.values()].sort((a, b) => b.time - a.time)) {
    const { tags, ...rest } = it;
    const o = { ...rest, companies: [...new Set(tags.map(t => t.c))], more: [] };
    if (it.kind === 'kr' || it.kind === 'world') {
      const ko = it.kind === 'kr', tk = tokens(it.title, ko);
      const hit = leads.find(l => l.o.kind === it.kind && l.o.time - it.time < 2 * 864e5 && similar(l.tk, tk, ko));
      if (hit) {
        hit.o.more.push({ title: it.title, ko: it.ko, link: it.link, source: it.source, time: it.time });
        for (const c of o.companies) if (!hit.o.companies.includes(c)) hit.o.companies.push(c);
        if (!hit.o.image && it.image) hit.o.image = it.image;
        continue;
      }
      leads.push({ o, tk });
    }
    out.push(o);
  }
  const src = [...sources.values()].map(s => ({ name: s.name, type: s.type, lastOk: s.lastOk, error: s.error, companies: s.subs.map(x => x.company) }));
  const status = { updatedAt: round.updatedAt, next: round.start + EVERY, running: round.running, done: sources.size - pending().length, total: sources.size };
  return cache = JSON.stringify({ version, status, companies, items: out.slice(0, 2500), sources: src });
}

/* ---------- 회사 추가·수정 ---------- */
class Bad extends Error {}
const list = v => (Array.isArray(v) ? v : []).map(s => String(s).trim()).filter(Boolean).slice(0, 40);

async function resolveYoutube(input, known) {
  const same = known.find(k => k.id === input || k.name === input);
  if (same) return same;
  const id = input.match(/(?:^|channel\/)(UC[\w-]{22})(?:$|[/?])/)?.[1];
  const handle = input.match(/(?:^|youtube\.com\/)@([^/?\s]+)/)?.[1];
  if (!id && !handle) throw new Bad(`유튜브 채널 "${input}"은 @핸들 또는 채널 주소로 적어 주세요.`);
  let html;
  try { html = await get('https://www.youtube.com/' + (id ? `channel/${id}` : '@' + encodeURIComponent(decodeURIComponent(handle)))); }
  catch { throw new Bad(`유튜브 채널 "${input}"을 찾지 못했습니다. 핸들을 확인해 주세요.`); }
  const cid = html.match(/"externalId":"(UC[\w-]{22})"/)?.[1];
  if (!cid) throw new Bad(`유튜브 채널 "${input}"을 찾지 못했습니다. 핸들을 확인해 주세요.`);
  return { id: cid, name: decode(html.match(/<meta property="og:title" content="([^"]+)"/)?.[1] ?? input) };
}

async function buildCompany(b, old) {
  const name = String(b.name ?? '').trim().slice(0, 40), nameEn = String(b.nameEn ?? '').trim().slice(0, 60);
  if (!name || !nameEn) throw new Bad('회사 이름을 한글과 영문 모두 적어 주세요.');
  if (companies.some(c => c.id !== old?.id && (c.name === name || c.nameEn.toLowerCase() === nameEn.toLowerCase()))) throw new Bad('이미 등록된 회사입니다.');
  const x = list(b.x).map(s => {
    const h = s.match(/^(?:https?:\/\/(?:www\.)?(?:x|twitter)\.com\/|@)?(\w{1,15})\/?$/)?.[1];
    if (!h) throw new Bad(`X 계정 "${s}"의 형식을 확인해 주세요. 예: @SpaceX`);
    return old?.x?.find(o => o.handle.toLowerCase() === h.toLowerCase()) ?? { handle: h };
  });
  const feeds = [];
  for (const u of list(b.feeds)) {
    const known = old?.feeds?.find(f => f.url === u);
    if (known) { feeds.push(known); continue; }
    const url = httpUrl(u);
    if (!url) throw new Bad(`RSS 주소 "${u}"를 확인해 주세요.`);
    let xml; try { xml = await get(url); parseXml(xml, { url, name: '', type: 'feed' }); }
    catch { throw new Bad(`"${u}"에서 RSS를 읽지 못했습니다.`); }
    feeds.push({ url, name: plain(inner(xml, 'title')).slice(0, 40) || new URL(url).hostname, onlyRelated: true });
  }
  const youtube = [];
  for (const y of list(b.youtube)) youtube.push(await resolveYoutube(y, old?.youtube ?? []));
  const q = s => `intitle:"${s.replace(/"/g, '')}"`;
  const renamed = !old || old.name !== name || old.nameEn !== nameEn;
  return {
    id: old?.id ?? 'c' + Date.now().toString(36), name, nameEn,
    color: old?.color ?? (COLORS.find(c => !companies.some(o => o.color === c)) ?? COLORS[companies.length % COLORS.length]),
    keywords: [...new Set([name, nameEn, ...list(b.keywords)])],
    newsKo: renamed ? [q(name)] : old.newsKo, newsEn: renamed ? [q(nameEn)] : old.newsEn,
    x, youtube, bluesky: old?.bluesky ?? [], feeds
  };
}

/* ---------- HTTP ---------- */
const FILES = { '/': ['index.html', 'text/html'], '/style.css': ['style.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'], '/hero.webp': ['hero.webp', 'image/webp'] };
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

async function body(req) {
  let s = '';
  for await (const chunk of req) { s += chunk; if (s.length > 50_000) throw new Bad('내용이 너무 깁니다.'); }
  try { return JSON.parse(s); } catch { throw new Bad('요청 형식이 올바르지 않습니다.'); }
}

const server = http.createServer(async (req, res) => {
  const send = (code, data, type = 'application/json') => {
    res.writeHead(code, { 'content-type': `${type}${type.startsWith('image') ? '' : '; charset=utf-8'}`, 'cache-control': type.startsWith('image') ? 'max-age=86400' : 'no-cache', 'x-content-type-options': 'nosniff' });
    res.end(data);
  };
  try {
    // 다른 웹사이트가 이 서버를 조작하지 못하게 막는다
    if (!HOSTS.has(req.headers.host)) return send(403, '{"error":"허용되지 않은 주소"}');
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET') {
      if (url.pathname === '/api/feed') return Number(url.searchParams.get('v')) === version && cache ? send(200, '{"same":true}') : send(200, feed());
      const f = FILES[url.pathname];
      return f ? send(200, await readFile(path.join(ROOT, 'public', f[0])), f[1]) : send(404, '{"error":"없는 주소"}');
    }
    const origin = req.headers.origin;
    if (!req.headers['content-type']?.startsWith('application/json') || (origin && !HOSTS.has(origin.replace('http://', '')))) return send(403, '{"error":"허용되지 않은 요청"}');

    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      if (round.running) throw new Bad('이미 업데이트하는 중입니다.');
      if (Date.now() - round.updatedAt < 5 * MIN) throw new Bad('방금 업데이트했습니다. 5분 뒤에 다시 눌러 주세요.');
      startRound();
      return send(200, '{"ok":true}');
    }
    const m = url.pathname.match(/^\/api\/companies(?:\/(\w+))?$/);
    if (m) {
      const old = m[1] && companies.find(c => c.id === m[1]);
      if (m[1] && !old) return send(404, '{"error":"없는 회사입니다."}');
      let next;
      if (req.method === 'DELETE' && old) next = companies.filter(c => c !== old);
      else if (req.method === 'PUT' && old) { const c = await buildCompany(await body(req), old); next = companies.map(o => o.id === c.id ? c : o); }
      else if (req.method === 'POST' && !old) { const c = await buildCompany(await body(req)); next = [...companies, c]; }
      else return send(405, '{"error":"지원하지 않는 요청"}');
      await writeJson(CONFIG, next, 2);
      companies = next;
      rebuildSources();
      return send(200, '{"ok":true}');
    }
    send(404, '{"error":"없는 주소"}');
  } catch (e) {
    if (!(e instanceof Bad)) console.error(e);
    if (!res.headersSent) send(e instanceof Bad ? 400 : 500, JSON.stringify({ error: e instanceof Bad ? e.message : '서버 오류가 났습니다.' }));
  }
});

/* ---------- 공개용 사이트 만들기: node server.mjs --build ---------- */
// 한 회차를 수집·번역한 뒤 서버 없이 열리는 사이트를 dist 폴더에 만든다
async function build() {
  const out = process.env.OUT_DIR || path.join(ROOT, 'dist');
  const deadline = Date.now() + 14 * MIN;
  startRound();
  translator(); lane(isGoogle, 5000); lane(s => !isGoogle(s), 400);
  const untranslated = () => [...items.values()].filter(i => !i.ko && !hangul(i.title)).length;
  while (Date.now() < deadline && (round.running || untranslated())) { clock(); await sleep(1000); }
  round.running = false; round.updatedAt = Date.now();

  const ok = [...sources.values()].filter(s => s.lastOk >= round.start).length;
  for (const s of sources.values()) if (s.error) console.log(`실패: ${s.name} (${s.type}) ${s.error}`);
  console.log(`소스 ${ok}/${sources.size}곳 성공, 글 ${items.size}건, 번역 안 된 글 ${untranslated()}건`);
  if (!ok || !items.size) throw new Error('수집된 소식이 없어 사이트를 만들지 않습니다.');

  // 자동 업데이트는 한국 시각 0, 3, 6 … 21시 13분에 시작한다 (.github/workflows/update.yml)
  const slot = 13 * MIN;
  const next = Math.floor((Date.now() - slot) / EVERY) * EVERY + EVERY + slot;
  cache = null;
  const data = JSON.parse(feed());
  Object.assign(data, { version: Date.now(), status: { ...data.status, next, running: false } });

  await mkdir(out, { recursive: true });
  for (const f of ['style.css', 'app.js', 'hero.webp']) await copyFile(path.join(ROOT, 'public', f), path.join(out, f));
  let html = (await readFile(path.join(ROOT, 'public', 'index.html'), 'utf8')).replace('<html lang="ko">', '<html lang="ko" data-static>');
  const site = httpUrl(process.env.SITE_URL ?? '');
  if (site) html = html.replace('</head>', `<meta property="og:url" content="${site}">\n<meta property="og:image" content="${new URL('hero.webp', site.endsWith('/') ? site : site + '/')}">\n</head>`);
  await writeFile(path.join(out, 'index.html'), html);
  await writeFile(path.join(out, 'feed.json'), JSON.stringify(data));
  await writeJson(STORE, [...items.values()]);
}

await mkdir(DATA, { recursive: true });
companies = await readJson(CONFIG, []);
try { items = new Map((await readJson(STORE, [])).map(i => { i.id = idOf(i); if (i.ko && missed(i.title, i.ko)) delete i.ko; return [i.id, i]; })); } catch { console.error('저장된 글을 읽지 못해 새로 수집합니다.'); }
try { const s = await readJson(STATE, null); if (s) { round = s.round; savedSources = s.sources; } } catch { console.error('업데이트 기록을 읽지 못해 새로 시작합니다.'); }
rebuildSources();
if (process.argv.includes('--build')) {
  try { await build(); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); }
}
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `이미 실행 중입니다: http://localhost:${PORT}` : e); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  console.log(`뉴스피드 실행 중: http://localhost:${PORT}`);
  clock(); setInterval(clock, 1000);
  translator();
  lane(isGoogle, 5000);
  lane(s => !isGoogle(s), 400);
});
