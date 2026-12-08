'use strict';

/* ============================================================
   Curated Channels: your own YouTube channels built from the
   creators you pick. Everything is stored in this browser.
   ============================================================ */

/* ---------- Version and changelog ----------
   To release: add an entry at the top of CHANGELOG, put the same number in
   version.txt, commit, tag (vX.Y.Z) and push. Newest entry first. */
const CHANGELOG = [
  {
    version: '1.3.0', date: '2026-12-08',
    changes: [
      'Search now understands AND, OR and parentheses, like Google: "second brain" (obsidian OR notion) -beginner.',
      'Type AND and OR in capitals. Once a search uses them, every word is required unless it’s joined with OR.',
      'New “?” button next to the search box with search tips. Click an example to try it.',
    ],
  },
  {
    version: '1.2.0', date: '2026-12-08',
    changes: [
      'Smarter search: adding words no longer hides results. Videos with all your words come first, then videos with some of them, below a divider.',
      'Rarer words count for more, and matches in the title rank above matches in the description.',
      'Short words like “AI” or “2.0” only match whole words, so “AI” no longer finds “said”.',
      'Put words in quotes to require an exact phrase, like "second brain".',
    ],
  },
  {
    version: '1.1.0', date: '2026-12-08',
    changes: [
      'The version number now shows at the bottom of the sidebar. Click it to see what changed.',
      'A “What’s new” note appears once after each update.',
      'If a new version comes out while the app is open, a banner offers to reload.',
    ],
  },
  {
    version: '1.0.0', date: '2026-12-08',
    changes: [
      'First release: build channels from creators you pick, with each creator’s full video history.',
      'Search inside a channel by title, tags and description.',
      'Progress is saved as you watch. Videos count as watched at 90%, and you can mark them by hand.',
      'Export a channel to share it, and import channels from friends.',
    ],
  },
];
const APP_VERSION = window.APP_VERSION || CHANGELOG[0].version;

function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}

const API = 'https://www.googleapis.com/youtube/v3/';
const PAGE = 48;
const STALE_MS = 3 * 60 * 60 * 1000; // auto-refresh a creator after 3 hours

/* ---------- Local storage ---------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem('cc:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('cc:' + k, JSON.stringify(v)); },
};

const state = {
  apiKey: LS.get('apiKey', ''),
  curations: LS.get('curations', []),   // [{id, name, creatorIds: []}]
  creators: LS.get('creators', {}),     // channelId -> creator
  watched: new Set(LS.get('watched', [])),
  progress: LS.get('progress', {}),     // videoId -> seconds watched (unfinished videos only)
  prefs: Object.assign({ shorts: '60', sort: 'newest' }, LS.get('prefs', {})),
  activeId: LS.get('activeId', null),
  videos: [],
  query: '',
  creatorFilter: null,
  shown: PAGE,
  syncing: false,
};

function save() {
  LS.set('curations', state.curations);
  LS.set('creators', state.creators);
  LS.set('activeId', state.activeId);
  LS.set('prefs', state.prefs);
}
if (!state.prefs.watchFilter) state.prefs.watchFilter = state.prefs.hideWatched ? 'unwatched' : 'all';
delete state.prefs.hideWatched;

function saveWatched() { LS.set('watched', [...state.watched]); }
function saveProgress() { LS.set('progress', state.progress); }
// Marking watched or unwatched both clear saved progress, so the next play starts fresh.
function setWatched(id, on) {
  if (on) state.watched.add(id); else state.watched.delete(id);
  delete state.progress[id];
  saveWatched();
  saveProgress();
}
const WATCHED_AT = 0.9; // counts as watched once 90% has been played
function activeCuration() { return state.curations.find(c => c.id === state.activeId) || null; }
function uid() { return Math.random().toString(36).slice(2, 10); }

/* ---------- IndexedDB (video cache) ---------- */
const DB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('curated-channels', 1);
      r.onupgradeneeded = () => {
        const s = r.result.createObjectStore('videos', { keyPath: 'id' });
        s.createIndex('creatorId', 'creatorId');
      };
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async req(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('videos', mode);
      const out = fn(tx.objectStore('videos'));
      tx.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      tx.onerror = () => rej(tx.error);
    });
  },
  byCreator(cid) { return this.req('readonly', s => s.index('creatorId').getAll(cid)); },
  idsByCreator(cid) { return this.req('readonly', s => s.index('creatorId').getAllKeys(cid)); },
  put(list) { return this.req('readwrite', s => { list.forEach(v => s.put(v)); }); },
  deleteCreator(cid) {
    return this.req('readwrite', s => {
      const c = s.index('creatorId').openKeyCursor(cid);
      c.onsuccess = () => { const cur = c.result; if (cur) { s.delete(cur.primaryKey); cur.continue(); } };
    });
  },
};

/* ---------- Quota tracking (resets midnight Pacific) ---------- */
function ptDate() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); }
function quotaUsed() { const q = LS.get('quota', {}); return q.date === ptDate() ? q.units : 0; }
function addQuota(n) { LS.set('quota', { date: ptDate(), units: quotaUsed() + n }); renderQuota(); }
function renderQuota() {
  document.getElementById('quota').textContent = `API use today: ${quotaUsed().toLocaleString()} / 10,000 units`;
}

/* ---------- YouTube API ---------- */
async function yt(endpoint, params, cost = 1) {
  if (!state.apiKey) throw new Error('Add your YouTube API key in Settings first.');
  const qs = new URLSearchParams({ ...params, key: state.apiKey });
  let res;
  try { res = await fetch(API + endpoint + '?' + qs); }
  catch { throw new Error('Could not reach YouTube. Check your internet connection.'); }
  addQuota(cost);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = data?.error?.errors?.[0]?.reason || '';
    const msg = (data?.error?.message || res.statusText || '').replace(/<[^>]+>/g, '');
    const err = new Error(msg);
    err.reason = reason;
    if (reason === 'quotaExceeded') err.message = "You've used today's free YouTube API quota. It resets at midnight Pacific time.";
    else if (reason === 'keyInvalid' || /API key not valid/i.test(msg)) err.message = 'YouTube rejected the API key. Check it in Settings.';
    else if (/referer|referrer/i.test(msg)) err.message = `Your API key is restricted to other websites. In Google Cloud, add ${location.origin}/* to the key's website restrictions.`;
    else if (!['playlistNotFound'].includes(reason)) err.message = 'YouTube API error: ' + msg;
    throw err;
  }
  return data;
}

function parseCreatorInput(raw) {
  let s = raw.trim();
  if (!s) return null;
  if (/^UC[\w-]{22}$/.test(s)) return { id: s };
  if (/^@[^\s/]+$/.test(s)) return { handle: s };
  if (/^(https?:\/\/)?([\w-]+\.)*(youtube\.com|youtu\.be)\//i.test(s)) {
    if (!/^https?:/i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch { return { query: raw.trim() }; }
    const parts = u.pathname.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch { return p; } });
    if (/youtu\.be$/i.test(u.hostname) && parts[0]) return { videoId: parts[0] };
    const v = u.searchParams.get('v');
    if (v) return { videoId: v };
    if (parts[0] === 'channel' && parts[1]) return { id: parts[1] };
    if (parts[0] && parts[0].startsWith('@')) return { handle: parts[0] };
    if (['shorts', 'live', 'embed'].includes(parts[0]) && parts[1]) return { videoId: parts[1] };
    if (parts[0] === 'user' && parts[1]) return { username: parts[1] };
    if (parts[0] === 'c' && parts[1]) return { query: parts[1] };
    if (parts[0]) return { query: parts[0] };
    return null;
  }
  return { query: s };
}

async function fetchChannel(params) {
  const d = await yt('channels', { part: 'snippet,contentDetails,statistics', ...params });
  const c = d.items && d.items[0];
  if (!c) return null;
  return {
    id: c.id,
    title: c.snippet.title,
    handle: c.snippet.customUrl || '',
    thumb: c.snippet.thumbnails?.default?.url || '',
    uploadsId: c.contentDetails?.relatedPlaylists?.uploads || ('UU' + c.id.slice(2)),
    videoCount: Number(c.statistics?.videoCount || 0),
    complete: false,
    syncedAt: 0,
  };
}

// Returns {creator} or {choices} (when we had to search by name).
async function resolveCreator(input) {
  const p = parseCreatorInput(input);
  if (!p) throw new Error('Paste a channel link, an @handle, or a video link.');
  if (p.id) return { creator: await fetchChannel({ id: p.id }) };
  if (p.handle) return { creator: await fetchChannel({ forHandle: p.handle }) };
  if (p.username) {
    const c = await fetchChannel({ forUsername: p.username });
    if (c) return { creator: c };
    p.query = p.username;
  }
  if (p.videoId) {
    const d = await yt('videos', { part: 'snippet', id: p.videoId });
    const cid = d.items?.[0]?.snippet?.channelId;
    if (!cid) throw new Error("Couldn't find that video.");
    return { creator: await fetchChannel({ id: cid }) };
  }
  const d = await yt('search', { part: 'snippet', type: 'channel', q: p.query, maxResults: 6 }, 100);
  return {
    choices: (d.items || []).map(it => ({
      id: it.snippet.channelId || it.id.channelId,
      title: it.snippet.channelTitle || it.snippet.title,
      thumb: it.snippet.thumbnails?.default?.url || '',
      description: it.snippet.description || '',
    })),
  };
}

function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso || '');
  if (!m) return 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + Math.round(+m[4] || 0);
}

function toVideo(v, creatorId) {
  const s = v.snippet || {};
  return {
    id: v.id,
    creatorId,
    title: s.title || '',
    description: s.description || '',
    tags: s.tags || [],
    publishedAt: s.publishedAt || '',
    thumb: s.thumbnails?.medium?.url || s.thumbnails?.default?.url || '',
    duration: parseDuration(v.contentDetails?.duration),
    views: Number(v.statistics?.viewCount || 0),
  };
}

// Fetch new uploads for one creator. First run pulls the whole history;
// later runs stop as soon as they reach a video already saved.
async function syncCreator(c, progress) {
  const known = new Set(await DB.idsByCreator(c.id));
  const newIds = [];
  let token = '';
  let reachedEnd = false;
  outer: while (true) {
    let d;
    try {
      d = await yt('playlistItems', { part: 'contentDetails', playlistId: c.uploadsId, maxResults: 50, ...(token ? { pageToken: token } : {}) });
    } catch (e) {
      if (e.reason === 'playlistNotFound') { reachedEnd = true; break; } // channel has no uploads
      throw e;
    }
    for (const it of d.items || []) {
      const vid = it.contentDetails?.videoId;
      if (!vid) continue;
      if (known.has(vid)) { if (c.complete) break outer; continue; }
      newIds.push(vid);
      known.add(vid);
    }
    progress(`${c.title}: found ${newIds.length.toLocaleString()} new videos…`);
    token = d.nextPageToken;
    if (!token) { reachedEnd = true; break; }
  }
  for (let i = 0; i < newIds.length; i += 50) {
    const batch = newIds.slice(i, i + 50);
    const d = await yt('videos', { part: 'snippet,contentDetails,statistics', id: batch.join(','), maxResults: 50 });
    // Skip upcoming/live streams; they get picked up once they're finished.
    const vids = (d.items || []).filter(v => !['upcoming', 'live'].includes(v.snippet?.liveBroadcastContent)).map(v => toVideo(v, c.id));
    await DB.put(vids);
    progress(`${c.title}: saved ${Math.min(i + 50, newIds.length).toLocaleString()} of ${newIds.length.toLocaleString()} videos…`);
  }
  if (reachedEnd) c.complete = true;
  c.syncedAt = Date.now();
  save();
  return newIds.length;
}

async function syncCuration({ force = false, onlyIds = null } = {}) {
  const cur = activeCuration();
  if (!cur || state.syncing || !state.apiKey) return;
  const ids = (onlyIds || cur.creatorIds).filter(id => state.creators[id] &&
    (force || onlyIds || !state.creators[id].complete || Date.now() - state.creators[id].syncedAt > STALE_MS));
  if (!ids.length) return;
  state.syncing = true;
  setStatus('Checking for new videos…');
  updateRefreshBtn();
  let added = 0;
  try {
    for (const id of ids) {
      added += await syncCreator(state.creators[id], setStatus);
      if (state.activeId === cur.id) { await loadVideos(); renderFeed(); }
    }
    setStatus(added ? `Added ${added.toLocaleString()} videos.` : 'Up to date.');
    setTimeout(() => setStatus(''), 4000);
  } catch (e) {
    setStatus('');
    toast(e.message, true);
  } finally {
    state.syncing = false;
    updateRefreshBtn();
    if (state.activeId === cur.id) { await loadVideos(); renderFeed(); renderChips(); }
    renderSidebar();
  }
}

/* ---------- Search ---------- */
function norm(s) { return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }
function stem(t) { return t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t; }
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/* How search works:
   - Words are ranked, not all required. Videos with every word come first,
     then videos with some of them, so adding words never hides good results.
   - Rarer words count for more, and title matches beat tag and description matches.
   - "Quoted phrases" must appear. -word leaves out videos with that word.
   - Common words like "the" or "how" don't pull in videos on their own. */
const STOPWORDS = new Set(('a an and are as at be but by can do does for from how i in into is it its my ' +
  'of on or so that the this to vs was we what when where who why will with you your').split(' '));

// Words match from the start of a word, so "network" finds "networks". Short words
// (3 letters or fewer, like "ai" or "2.0") must be the whole word, so "ai" skips "said".
// With full = true the match runs to the end of the word, for highlighting.
function termRegex(text, full = false) {
  const words = text.split(' ');
  const last = words.length - 1;
  return '(?<![a-z0-9])' + words.map((w, i) => {
    if (i < last) return escRe(w);
    if (w.length <= 3) return escRe(w) + '(?![a-z0-9])';
    return escRe(stem(w)) + (full ? '[a-z0-9]*' : '');
  }).join('\\s+');
}

function parseQuery(q) {
  const words = [], phrases = [], excludes = [];
  const re = /(-?)"([^"]+)"|(-?)(\S+)/g;
  let m;
  while ((m = re.exec(q))) {
    const neg = (m[1] || m[3]) === '-';
    const quoted = m[2] != null;
    const text = norm((quoted ? m[2] : m[4]).trim()).replace(/\s+/g, ' ');
    if (!text || text === '-') continue;
    const term = { text, re: new RegExp(termRegex(text)), hl: termRegex(text, true), stop: !quoted && STOPWORDS.has(text) };
    (neg ? excludes : quoted ? phrases : words).push(term);
  }
  // A search made only of common words ("how to") still has to work.
  if (words.length && words.every(w => w.stop)) words.forEach(w => { w.stop = false; });
  const terms = [...phrases, ...words];
  const all = norm(q.replace(/(^|\s)-("[^"]*"|\S+)/g, ' ').replace(/"/g, ' ')).trim().replace(/\s+/g, ' ');
  return { terms, phrases, excludes, whole: terms.length > 1 && all ? new RegExp(termRegex(all)) : null };
}

/* ---------- Boolean search: AND, OR, ( ) ----------
   Used only when the search has AND, OR (in capitals) or parentheses. Then, as on
   Google, every word is required unless joined with OR, and OR binds tighter than
   AND: `brain obsidian OR notion` means brain AND (obsidian OR notion). */
function tokenize(q) {
  const out = [];
  let i = 0;
  while (i < q.length) {
    const ch = q[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '(' || ch === ')') { out.push({ type: ch }); i++; continue; }
    let neg = false;
    if (ch === '-' && i + 1 < q.length && !/\s/.test(q[i + 1])) { neg = true; i++; }
    if (q[i] === '(') { out.push({ type: '-' }); continue; } // -( group )
    if (q[i] === '"') {
      const end = q.indexOf('"', i + 1);
      const text = end === -1 ? q.slice(i + 1) : q.slice(i + 1, end);
      i = end === -1 ? q.length : end + 1;
      out.push({ type: 'term', text, quoted: true, neg });
      continue;
    }
    let j = i;
    while (j < q.length && !/[\s()"]/.test(q[j])) j++;
    const word = q.slice(i, j);
    i = j;
    if (!neg && (word === 'AND' || word === 'OR')) out.push({ type: word });
    else out.push({ type: 'term', text: word, quoted: false, neg });
  }
  return out;
}

const TRUE_NODE = { op: 'true' };

// Returns { root, terms } or null when the search has no operators.
function parseBoolean(q) {
  const raw = tokenize(q);
  if (!raw.some(t => ['AND', 'OR', '(', ')'].includes(t.type))) return null;
  // Drop ")" with no matching "(" so a typo doesn't split the search in two.
  let depth = 0;
  const tokens = raw.filter(t => {
    if (t.type === '(') depth++;
    if (t.type === ')') { if (!depth) return false; depth--; }
    return true;
  });
  const terms = []; // words to rank and highlight (not the ones being excluded)
  let p = 0;
  const peek = () => tokens[p];

  function termNode(t, negated) {
    const text = norm(t.text.trim()).replace(/\s+/g, ' ');
    if (!/[a-z0-9]/.test(text)) return TRUE_NODE;
    const stop = !t.quoted && STOPWORDS.has(text);
    if (stop && !negated) return TRUE_NODE; // "the", "how" etc. don't narrow results
    const term = { text, re: new RegExp(termRegex(text)), hl: termRegex(text, true), stop: false };
    if (!negated) terms.push(term);
    return { op: 'term', term };
  }
  function parseUnary(negated) {
    const t = tokens[p++];
    if (!t || t.type === ')' || t.type === 'AND' || t.type === 'OR') return TRUE_NODE; // stray operator
    if (t.type === '-') return { op: 'not', kid: parseUnary(!negated) };
    if (t.type === '(') {
      const e = parseAnd(negated);
      if (peek()?.type === ')') p++;
      return e;
    }
    const node = termNode(t, t.neg !== negated);
    return t.neg ? { op: 'not', kid: node } : node;
  }
  function parseOr(negated) {
    const kids = [parseUnary(negated)];
    while (peek()?.type === 'OR') {
      p++;
      if (!peek() || [')', 'AND', 'OR'].includes(peek().type)) break;
      kids.push(parseUnary(negated));
    }
    return kids.length === 1 ? kids[0] : { op: 'or', kids };
  }
  function parseAnd(negated) {
    const kids = [];
    while (p < tokens.length && peek().type !== ')') {
      if (peek().type === 'AND' || peek().type === 'OR') { p++; continue; }
      kids.push(parseOr(negated));
    }
    return kids.length === 1 ? kids[0] : kids.length ? { op: 'and', kids } : TRUE_NODE;
  }

  const kids = [];
  while (p < tokens.length) {
    if (peek().type === ')') { p++; continue; } // unmatched ")"
    kids.push(parseAnd(false));
  }
  const root = kids.length === 1 ? kids[0] : kids.length ? { op: 'and', kids } : TRUE_NODE;
  return { root, terms };
}

function evalNode(node, v) {
  switch (node.op) {
    case 'true': return true;
    case 'term': return node.term.re.test(v._t) || node.term.re.test(v._g) || node.term.re.test(v._d);
    case 'not': return !evalNode(node.kid, v);
    case 'and': return node.kids.every(k => evalNode(k, v));
    case 'or': return node.kids.some(k => evalNode(k, v));
  }
  return true;
}

// Words to highlight for either kind of search.
function highlightTerms(q) {
  const b = parseBoolean(q);
  return (b ? b.terms : parseQuery(q).terms).filter(t => !t.stop);
}

// Returns matching videos with v._score (higher is better) and v._full (has every word).
// With keepAll, every video in the list is kept and only scored (boolean search
// has already decided which videos match).
function searchVideos(list, pq, { keepAll = false, total = list.length } = {}) {
  const { terms, phrases, excludes, whole } = pq;
  const rows = [];
  for (const v of list) {
    if (excludes.some(x => x.re.test(v._t) || x.re.test(v._g) || x.re.test(v._d))) continue;
    // Bits: 4 = in title, 2 = in tags, 1 = in description.
    const hits = terms.map(t => (t.re.test(v._t) ? 4 : 0) | (t.re.test(v._g) ? 2 : 0) | (t.re.test(v._d) ? 1 : 0));
    if (!keepAll) {
      if (phrases.some((_, i) => !hits[i])) continue;
      if (terms.length && !terms.some((t, i) => hits[i] && !t.stop)) continue;
    }
    rows.push({ v, hits });
  }
  const n = Math.max(total, 1);
  const weight = terms.map((t, i) => {
    const df = rows.reduce((c, r) => c + (r.hits[i] ? 1 : 0), 0) || 1;
    return Math.log(1 + n / df) * (t.stop ? 0.2 : 1);
  });
  return rows.map(({ v, hits }) => {
    let s = 0;
    hits.forEach((h, i) => { s += weight[i] * ((h & 4 ? 10 : 0) + (h & 2 ? 5 : 0) + (h & 1 ? 2 : 0)); });
    if (whole) { if (whole.test(v._t)) s += 30; else if (whole.test(v._g) || whole.test(v._d)) s += 10; }
    v._score = s;
    v._full = keepAll || terms.every((t, i) => t.stop || hits[i]);
    return v;
  });
}

function prep(v) {
  v._t = norm(v.title);
  v._d = norm(v.description);
  v._g = norm(v.tags.join(' '));
  return v;
}

function isShort(v) {
  const p = state.prefs.shorts;
  return p !== 'show' && v.duration > 0 && v.duration <= Number(p);
}

function filteredVideos() {
  let list = state.videos;
  if (state.creatorFilter) list = list.filter(v => v.creatorId === state.creatorFilter);
  list = list.filter(v => !isShort(v));
  const wf = state.prefs.watchFilter;
  if (wf === 'unwatched') list = list.filter(v => !state.watched.has(v.id));
  else if (wf === 'progress') list = list.filter(v => !state.watched.has(v.id) && state.progress[v.id]);
  else if (wf === 'watched') list = list.filter(v => state.watched.has(v.id));
  const sort = state.prefs.sort;
  const by = {
    relevance: (a, b) => b._score - a._score || b.publishedAt.localeCompare(a.publishedAt),
    oldest: (a, b) => a.publishedAt.localeCompare(b.publishedAt),
    views: (a, b) => b.views - a.views,
    newest: (a, b) => b.publishedAt.localeCompare(a.publishedAt),
  };
  const q = state.query.trim();
  const cmp = by[sort] || by.newest;
  const bq = q ? parseBoolean(q) : null;
  if (bq) {
    // AND / OR / ( ): only exact matches, ranked by the words being searched for.
    const matched = list.filter(v => evalNode(bq.root, v));
    return searchVideos(matched, { terms: bq.terms, phrases: [], excludes: [], whole: null }, { keepAll: true, total: list.length })
      .sort(cmp);
  }
  const pq = q ? parseQuery(q) : null;
  if (pq && (pq.terms.length || pq.excludes.length)) {
    // Videos with every word first, then partial matches, each in the chosen order.
    return searchVideos(list, pq).sort((a, b) => (b._full - a._full) || cmp(a, b));
  }
  list.forEach(v => { v._full = true; });
  return [...list].sort(sort === 'relevance' ? by.newest : (by[sort] || by.newest));
}

/* ---------- Formatting ---------- */
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtDuration(s) {
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
}
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
function ago(iso) {
  const diff = (new Date(iso).getTime() - Date.now()) / 1000;
  const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, s] of units) if (Math.abs(diff) >= s) return rtf.format(Math.round(diff / s), u);
  return 'just now';
}
function highlight(text, q) {
  const terms = highlightTerms(q || '');
  if (!terms.length) return esc(text);
  const re = new RegExp('(' + terms.sort((a, b) => b.text.length - a.text.length).map(t => t.hl).join('|') + ')', 'gi');
  // Match against the same accent-free text search uses, then mark the original characters.
  const plain = norm(text);
  if (plain.length !== text.length) return text.split(re).map((part, i) => (i % 2 ? '<mark>' + esc(part) + '</mark>' : esc(part))).join('');
  let out = '', last = 0;
  for (const m of plain.matchAll(re)) {
    if (!m[0]) continue;
    out += esc(text.slice(last, m.index)) + '<mark>' + esc(text.slice(m.index, m.index + m[0].length)) + '</mark>';
    last = m.index + m[0].length;
  }
  return out + esc(text.slice(last));
}
function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, u => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
}

/* ---------- UI helpers ---------- */
let toastTimer;
function toast(msg, isError = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 8000 : 4000);
}
function setStatus(msg) { const el = document.getElementById('status'); if (el) el.textContent = msg; }
function updateRefreshBtn() {
  const b = document.getElementById('refresh');
  if (b) { b.disabled = state.syncing; b.textContent = state.syncing ? 'Syncing…' : 'Refresh'; }
}

let closeModal = null;
function openModal(html, { wide = false, onClose } = {}) {
  closeModal?.();
  const root = document.getElementById('modal-root');
  root.innerHTML = `<div class="backdrop"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
    <button class="close" aria-label="Close">×</button>${html}</div></div>`;
  const back = root.firstElementChild;
  // onClose runs before the modal is removed so the player can still report its position.
  const close = () => { closeModal = null; onClose?.(); root.innerHTML = ''; };
  back.addEventListener('mousedown', e => { if (e.target === back) close(); });
  back.querySelector('.close').addEventListener('click', close);
  closeModal = close;
  return back.querySelector('.modal');
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && closeModal) closeModal();
  if (e.key === '/' && !closeModal && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
    const s = document.getElementById('search');
    if (s) { e.preventDefault(); s.focus(); }
  }
});

/* ---------- Rendering ---------- */
function renderSidebar() {
  const nav = document.getElementById('curation-list');
  nav.innerHTML = state.curations.map(c => `
    <button class="cur-item ${c.id === state.activeId ? 'active' : ''}" data-id="${c.id}">
      <span>${esc(c.name)}</span><span class="count">${c.creatorIds.length}</span>
    </button>`).join('');
  nav.querySelectorAll('.cur-item').forEach(b => b.addEventListener('click', () => selectCuration(b.dataset.id)));
}

function renderMain() {
  const main = document.getElementById('main');
  const cur = activeCuration();
  if (!state.apiKey) {
    main.innerHTML = `<div class="empty">
      <h2>Welcome to Curated Channels</h2>
      <p>Build your own YouTube channels from the creators you choose, then browse and search only their videos.</p>
      <p>To start, you need a free YouTube API key from Google. It takes about 5 minutes, and the next screen walks you through it.</p>
      <p><button class="btn primary" id="go-settings">Add API key</button></p>
      <p class="small">Already have channels from a friend or another browser?
        <button class="btn" id="go-import">Import channels</button></p>
      <p class="small">Everything stays in this browser: your key, your channels and your watch history.
        Nothing is sent anywhere except to YouTube.</p></div>`;
    main.querySelector('#go-settings').onclick = openSettings;
    main.querySelector('#go-import').onclick = pickImportFile;
    return;
  }
  if (!cur) {
    main.innerHTML = `<div class="empty"><h2>Make your first channel</h2>
      <p>For example, “AI”, then add the AI creators you like.</p>
      <button class="btn primary" id="first-cur">+ New channel</button></div>`;
    main.querySelector('#first-cur').onclick = newCuration;
    return;
  }
  const p = state.prefs;
  main.innerHTML = `
    <div class="head">
      <h1>${esc(cur.name)}</h1>
      <div class="head-actions">
        <button class="btn" id="manage">Creators (${cur.creatorIds.length})</button>
        <button class="btn" id="refresh">Refresh</button>
        <button class="btn" id="export-one" title="Save this channel and its creators to a file you can share">Export</button>
        <button class="btn" id="rename">Rename</button>
        <button class="btn danger" id="delete">Delete</button>
      </div>
    </div>
    <div id="status" class="muted small"></div>
    <div class="toolbar">
      <div class="search"><input id="search" type="search" placeholder="Search videos in ${esc(cur.name)}…   (press / to focus)" value="${esc(state.query)}" autocomplete="off"></div>
      <button class="btn" id="search-help" title="Search tips" aria-label="Search tips">?</button>
      <select id="sort" title="Sort">
        <option value="relevance">Best match</option>
        <option value="newest">Newest</option>
        <option value="oldest">Oldest</option>
        <option value="views">Most viewed</option>
      </select>
      <select id="shorts" title="Shorts">
        <option value="show">Show Shorts</option>
        <option value="60">Hide Shorts (1 min or less)</option>
        <option value="180">Hide Shorts (3 min or less)</option>
      </select>
      <select id="watch-filter" title="Watched status">
        <option value="all">All videos</option>
        <option value="unwatched">Not watched yet</option>
        <option value="progress">In progress</option>
        <option value="watched">Watched</option>
      </select>
    </div>
    <div class="chips" id="chips"></div>
    <div id="count" class="muted small"></div>
    <div class="grid" id="feed"></div>
    <div class="more"><button class="btn hidden" id="more">Show more</button></div>`;

  main.querySelector('#sort').value = p.sort;
  main.querySelector('#shorts').value = p.shorts;
  main.querySelector('#manage').onclick = manageCreators;
  main.querySelector('#refresh').onclick = () => syncCuration({ force: true });
  main.querySelector('#rename').onclick = renameCuration;
  main.querySelector('#export-one').onclick = () => exportChannels([cur]);
  main.querySelector('#search-help').onclick = showSearchHelp;
  main.querySelector('#delete').onclick = deleteCuration;

  let t;
  main.querySelector('#search').addEventListener('input', e => {
    clearTimeout(t);
    t = setTimeout(() => {
      const had = !!state.query.trim();
      state.query = e.target.value;
      const has = !!state.query.trim();
      // Switch to "Best match" when a search starts, back to "Newest" when cleared.
      if (!had && has && state.prefs.sort === 'newest') setSort('relevance');
      if (had && !has && state.prefs.sort === 'relevance') setSort('newest');
      state.shown = PAGE;
      renderFeed();
    }, 120);
  });
  main.querySelector('#sort').onchange = e => { setSort(e.target.value); renderFeed(); };
  main.querySelector('#shorts').onchange = e => { state.prefs.shorts = e.target.value; save(); state.shown = PAGE; renderFeed(); };
  main.querySelector('#watch-filter').value = p.watchFilter;
  main.querySelector('#watch-filter').onchange = e => { state.prefs.watchFilter = e.target.value; save(); state.shown = PAGE; renderFeed(); };
  main.querySelector('#more').onclick = () => { state.shown += PAGE; renderFeed(); };
  const feedEl = main.querySelector('#feed');
  feedEl.addEventListener('click', e => {
    const card = e.target.closest('.card');
    if (!card) return;
    if (e.target.closest('.watch-toggle')) {
      setWatched(card.dataset.id, !state.watched.has(card.dataset.id));
      renderFeed();
      return;
    }
    openPlayer(card.dataset.id);
  });
  feedEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.classList.contains('card')) openPlayer(e.target.dataset.id);
  });
  updateRefreshBtn();
  renderChips();
  renderFeed();
}

function setSort(v) {
  state.prefs.sort = v;
  save();
  const s = document.getElementById('sort');
  if (s) s.value = v;
}

function renderChips() {
  const el = document.getElementById('chips');
  const cur = activeCuration();
  if (!el || !cur) return;
  if (state.creatorFilter && !cur.creatorIds.includes(state.creatorFilter)) state.creatorFilter = null;
  el.innerHTML = `<button class="chip text ${state.creatorFilter ? '' : 'active'}" data-id="">All</button>` +
    cur.creatorIds.map(id => state.creators[id]).filter(Boolean).map(c => `
      <button class="chip ${state.creatorFilter === c.id ? 'active' : ''}" data-id="${c.id}">
        <img src="${esc(c.thumb)}" alt="" referrerpolicy="no-referrer" loading="lazy">${esc(c.title)}</button>`).join('');
  el.querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => {
    state.creatorFilter = b.dataset.id || null;
    state.shown = PAGE;
    renderChips();
    renderFeed();
  }));
}

function renderFeed() {
  const feed = document.getElementById('feed');
  const cur = activeCuration();
  if (!feed || !cur) return;
  const count = document.getElementById('count');
  const more = document.getElementById('more');
  if (!cur.creatorIds.length) {
    feed.innerHTML = '';
    count.innerHTML = '';
    more.classList.add('hidden');
    feed.innerHTML = `<div class="empty" style="grid-column:1/-1"><h2>No creators yet</h2>
      <p>Add the creators you want in this channel.</p><button class="btn primary" id="add-first">Add creators</button></div>`;
    feed.querySelector('#add-first').onclick = e => { e.stopPropagation(); manageCreators(); };
    return;
  }
  const list = filteredVideos();
  const q = state.query.trim();
  const total = state.videos.length;
  const fullCount = q ? list.filter(v => v._full).length : list.length;
  const partCount = list.length - fullCount;
  const nv = n => `${n.toLocaleString()} ${n === 1 ? 'video' : 'videos'}`;
  count.textContent = !q
    ? nv(list.length) + (list.length !== total ? ` (of ${total.toLocaleString()} saved)` : '')
    : partCount
      ? `${nv(fullCount)} with all of “${q}” · ${partCount.toLocaleString()} more with some of the words`
      : `${nv(list.length)} ${list.length === 1 ? 'matches' : 'match'} “${q}”`;
  if (!list.length) {
    feed.innerHTML = `<div class="empty" style="grid-column:1/-1">${
      total ? 'Nothing matches. Try fewer or different words.' : (state.syncing ? 'Fetching videos…' : 'No videos saved yet. Click Refresh.')}</div>`;
    more.classList.add('hidden');
    return;
  }
  feed.innerHTML = list.slice(0, state.shown).map((v, i) => {
    // Divider where the videos with every word end and partial matches begin.
    const divider = q && !v._full && (i === 0 || list[i - 1]._full)
      ? `<div class="divider">${fullCount ? 'Videos with some of your words' : 'No video has all of your words. These have some of them:'}</div>`
      : '';
    return divider + card(v, q);
  }).join('');
  more.classList.toggle('hidden', list.length <= state.shown);
}

function card(v, q) {
  const c = state.creators[v.creatorId];
  const w = state.watched.has(v.id);
  const p = !w && state.progress[v.id] && v.duration ? Math.min(100, (state.progress[v.id] / v.duration) * 100) : 0;
  return `<div class="card ${w ? 'is-watched' : ''}" data-id="${v.id}" role="button" tabindex="0">
    <div class="thumb"><img src="${esc(v.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">
      <button class="watch-toggle ${w ? 'on' : ''}" title="${w ? 'Mark as unwatched' : 'Mark as watched'}">${w ? '✓ Watched' : 'Mark watched'}</button>
      ${v.duration ? `<span class="badge">${fmtDuration(v.duration)}</span>` : ''}
      ${p ? `<div class="progress"><div style="width:${p.toFixed(1)}%"></div></div>` : ''}</div>
    <div class="card-title">${highlight(v.title, q)}</div>
    <div class="card-meta">${esc(c ? c.title : '')}<br>${compact.format(v.views)} views · ${ago(v.publishedAt)}${p ? ` · ${Math.round(p)}% watched` : ''}</div>
  </div>`;
}

/* ---------- Actions ---------- */
async function selectCuration(id) {
  state.activeId = id;
  state.query = '';
  state.creatorFilter = null;
  state.shown = PAGE;
  if (state.prefs.sort === 'relevance') state.prefs.sort = 'newest';
  save();
  renderSidebar();
  await loadVideos();
  renderMain();
  syncCuration();
}

async function loadVideos() {
  const cur = activeCuration();
  if (!cur) { state.videos = []; return; }
  const lists = await Promise.all(cur.creatorIds.map(id => DB.byCreator(id)));
  state.videos = lists.flat().map(prep);
}

function newCuration() {
  const name = prompt('Name your new channel (for example: AI, Woodworking, Cooking):');
  if (!name || !name.trim()) return;
  const c = { id: uid(), name: name.trim(), creatorIds: [] };
  state.curations.push(c);
  save();
  selectCuration(c.id).then(manageCreators);
}

function renameCuration() {
  const cur = activeCuration();
  const name = prompt('Rename channel:', cur.name);
  if (!name || !name.trim()) return;
  cur.name = name.trim();
  save();
  renderSidebar();
  renderMain();
}

async function deleteCuration() {
  const cur = activeCuration();
  if (!confirm(`Delete the channel “${cur.name}”? The creators' saved videos are removed too unless another channel uses them.`)) return;
  state.curations = state.curations.filter(c => c.id !== cur.id);
  for (const id of cur.creatorIds) await dropCreatorIfUnused(id);
  state.activeId = state.curations[0]?.id || null;
  save();
  if (state.activeId) selectCuration(state.activeId);
  else { renderSidebar(); renderMain(); }
}

async function dropCreatorIfUnused(id) {
  if (state.curations.some(c => c.creatorIds.includes(id))) return;
  delete state.creators[id];
  await DB.deleteCreator(id);
}

async function addCreatorToActive(creator) {
  const cur = activeCuration();
  if (cur.creatorIds.includes(creator.id)) { toast(`${creator.title} is already in this channel.`); return false; }
  if (!state.creators[creator.id]) state.creators[creator.id] = creator;
  cur.creatorIds.push(creator.id);
  save();
  renderSidebar();
  return true;
}

function manageCreators() {
  const cur = activeCuration();
  const modal = openModal(`
    <h2>Creators in ${esc(cur.name)}</h2>
    <div class="field">
      <input id="creator-input" placeholder="Paste a channel link, @handle, or any of their video links" autocomplete="off">
      <button class="btn primary" id="creator-add">Add</button>
    </div>
    <div class="muted small">Links and @handles cost 1 API unit. Typing just a name runs a search, which costs 100.</div>
    <div id="creator-msg" class="small" style="margin-top:8px"></div>
    <div id="choices"></div>
    <div class="section" id="current"></div>
    <div class="section" id="others"></div>`, { onClose: async () => { await loadVideos(); renderMain(); syncCuration(); } });

  const input = modal.querySelector('#creator-input');
  const msg = modal.querySelector('#creator-msg');
  const choicesEl = modal.querySelector('#choices');
  input.focus();

  const added = (c) => {
    msg.textContent = `Added ${c.title}. Their videos download when you close this window.`;
    input.value = '';
    choicesEl.innerHTML = '';
    drawLists();
  };

  async function add() {
    const val = input.value.trim();
    if (!val) return;
    msg.textContent = 'Looking up…';
    choicesEl.innerHTML = '';
    try {
      const r = await resolveCreator(val);
      if (r.creator) { if (await addCreatorToActive(r.creator)) added(r.creator); else msg.textContent = ''; return; }
      if (!r.choices.length) { msg.textContent = 'No channels found with that name.'; return; }
      msg.textContent = 'Which one did you mean?';
      choicesEl.innerHTML = r.choices.map(c => `<button class="choice" data-id="${esc(c.id)}">
        <img src="${esc(c.thumb)}" alt="" referrerpolicy="no-referrer"><div><div><b>${esc(c.title)}</b></div>
        <div class="muted small">${esc(c.description.slice(0, 120))}</div></div></button>`).join('');
      choicesEl.querySelectorAll('.choice').forEach(b => b.onclick = async () => {
        msg.textContent = 'Adding…';
        try {
          const c = await fetchChannel({ id: b.dataset.id });
          if (c && await addCreatorToActive(c)) added(c);
        } catch (e) { msg.textContent = e.message; }
      });
    } catch (e) {
      msg.textContent = e.message;
    }
  }
  modal.querySelector('#creator-add').onclick = add;
  input.addEventListener('keydown', e => { if (e.key === 'Enter') add(); });

  function drawLists() {
    const curEl = modal.querySelector('#current');
    const creators = cur.creatorIds.map(id => state.creators[id]).filter(Boolean);
    const counts = {};
    state.videos.forEach(v => { counts[v.creatorId] = (counts[v.creatorId] || 0) + 1; });
    curEl.innerHTML = `<h3>In this channel (${creators.length})</h3>` + (creators.length ? creators.map(c => `
      <div class="creator-row">
        <img src="${esc(c.thumb)}" alt="" referrerpolicy="no-referrer">
        <div class="info"><div class="name">${esc(c.title)}</div>
          <div class="muted small">${esc(c.handle)} · ${c.syncedAt ? `${(counts[c.id] || 0).toLocaleString()} videos saved${c.complete ? '' : ' (still downloading history)'}` : 'not downloaded yet'}</div></div>
        <button class="btn danger" data-remove="${c.id}">Remove</button>
      </div>`).join('') : '<div class="muted small">None yet.</div>');
    curEl.querySelectorAll('[data-remove]').forEach(b => b.onclick = async () => {
      const id = b.dataset.remove;
      cur.creatorIds = cur.creatorIds.filter(x => x !== id);
      await dropCreatorIfUnused(id);
      save();
      renderSidebar();
      state.videos = state.videos.filter(v => v.creatorId !== id);
      drawLists();
    });

    const othersEl = modal.querySelector('#others');
    const others = Object.values(state.creators).filter(c => !cur.creatorIds.includes(c.id));
    othersEl.innerHTML = others.length ? `<h3>From your other channels</h3><div class="chips">` + others.map(c => `
      <button class="chip" data-add="${c.id}"><img src="${esc(c.thumb)}" alt="" referrerpolicy="no-referrer">+ ${esc(c.title)}</button>`).join('') + '</div>' : '';
    othersEl.querySelectorAll('[data-add]').forEach(b => b.onclick = async () => {
      const c = state.creators[b.dataset.add];
      if (await addCreatorToActive(c)) added(c);
    });
  }
  drawLists();
}

let ytReady = null;
function loadYT() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (ytReady) return ytReady;
  ytReady = new Promise((res, rej) => {
    window.onYouTubeIframeAPIReady = () => res();
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { ytReady = null; rej(new Error('Could not load the YouTube player. Check your connection.')); };
    document.head.appendChild(s);
  });
  return ytReady;
}

function openPlayer(id) {
  const v = state.videos.find(x => x.id === id);
  if (!v) return;
  const c = state.creators[v.creatorId];
  const saved = state.progress[v.id] || 0;
  const resumeAt = saved > 10 && (!v.duration || saved < v.duration - 10) ? Math.floor(saved) : 0;
  let player = null, timer = null, closed = false;

  // Save how far you've got; past 90% the video counts as watched.
  const record = () => {
    if (!player || typeof player.getCurrentTime !== 'function' || state.watched.has(v.id)) return;
    const t = player.getCurrentTime() || 0;
    const d = player.getDuration() || v.duration;
    if (t < 1) return;
    if (d && t / d >= WATCHED_AT) { setWatched(v.id, true); updateBtn(); }
    else { state.progress[v.id] = Math.round(t); saveProgress(); }
  };

  const modal = openModal(`
    <div class="player"><div id="yt-player"></div></div>
    <div class="player-info">
      <h2>${esc(v.title)}</h2>
      <div class="muted">${esc(c ? c.title : '')} · ${compact.format(v.views)} views · ${new Date(v.publishedAt).toLocaleDateString()}</div>
      <div class="player-actions">
        <button class="btn" id="watch-toggle"></button>
        ${resumeAt ? `<button class="btn" id="start-over">Start over (resumed at ${fmtDuration(resumeAt)})</button>` : ''}
        <a class="btn" href="https://www.youtube.com/watch?v=${esc(v.id)}${resumeAt ? '&t=' + resumeAt : ''}" target="_blank" rel="noopener noreferrer">Open on YouTube</a>
      </div>
      <div class="desc">${linkify(v.description) || '<span class="muted">No description.</span>'}</div>
    </div>`, {
    wide: true,
    onClose: () => {
      closed = true;
      record();
      clearInterval(timer);
      try { player?.destroy(); } catch { /* already gone */ }
      renderFeed();
    },
  });

  const btn = modal.querySelector('#watch-toggle');
  function updateBtn() { btn.textContent = state.watched.has(v.id) ? '✓ Watched (mark as unwatched)' : 'Mark as watched'; }
  updateBtn();
  btn.onclick = () => { setWatched(v.id, !state.watched.has(v.id)); updateBtn(); };

  const so = modal.querySelector('#start-over');
  if (so) so.onclick = () => {
    delete state.progress[v.id];
    saveProgress();
    player?.seekTo?.(0, true);
    so.remove();
  };

  loadYT().then(() => {
    if (closed) return;
    player = new YT.Player('yt-player', {
      host: 'https://www.youtube-nocookie.com',
      videoId: v.id,
      width: '100%',
      height: '100%',
      playerVars: { autoplay: 1, rel: 0, start: resumeAt, origin: location.origin },
      events: {
        onStateChange: e => {
          if (e.data === YT.PlayerState.PAUSED) record();
          if (e.data === YT.PlayerState.ENDED && !state.watched.has(v.id)) { setWatched(v.id, true); updateBtn(); }
        },
      },
    });
    timer = setInterval(() => {
      if (player?.getPlayerState?.() === YT.PlayerState.PLAYING) record();
    }, 5000);
  }).catch(e => toast(e.message, true));
}

function openSettings() {
  const modal = openModal(`
    <h2>Settings</h2>
    <div class="section" style="margin-top:0">
      <h3>YouTube API key</h3>
      <div class="field">
        <input id="key" type="password" placeholder="Paste your API key" value="${esc(state.apiKey)}" autocomplete="off">
        <button class="btn" id="show-key">Show</button>
        <button class="btn primary" id="save-key">Save</button>
      </div>
      <div id="key-msg" class="small"></div>
      <div class="help">
        <b>How to get a free key (about 5 minutes):</b>
        <ol>
          <li>Go to <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer">console.cloud.google.com</a> and sign in with your Google account.</li>
          <li>Create a new project (top bar, “Select a project”, then “New project”). Any name works.</li>
          <li>Open “APIs &amp; Services”, then “Library”. Search for <b>YouTube Data API v3</b> and click Enable.</li>
          <li>Open “APIs &amp; Services”, then “Credentials”. Click “Create credentials”, then “API key”.</li>
          <li>Recommended: edit the key, restrict it to the YouTube Data API v3, and under website restrictions allow <code>${esc(location.origin)}/*</code>. That way the key only works on this site.</li>
          <li>Copy the key and paste it above.</li>
        </ol>
        The key is stored only in this browser. You get 10,000 free units a day, which is plenty for personal use.
      </div>
    </div>
    <div class="section">
      <h3>Backup</h3>
      <div class="help">Saves all your channels and their creator lists to a file. Videos are re-downloaded after an import. To share one channel, use the Export button on that channel.</div>
      <div class="field" style="margin-top:8px">
        <button class="btn" id="export">Export all channels</button>
        <button class="btn" id="import">Import channels</button>
      </div>
    </div>`);

  const keyEl = modal.querySelector('#key');
  const msg = modal.querySelector('#key-msg');
  modal.querySelector('#show-key').onclick = e => {
    keyEl.type = keyEl.type === 'password' ? 'text' : 'password';
    e.target.textContent = keyEl.type === 'password' ? 'Show' : 'Hide';
  };
  modal.querySelector('#save-key').onclick = async () => {
    const k = keyEl.value.trim();
    if (!k) { msg.textContent = 'Paste a key first.'; return; }
    const prev = state.apiKey;
    state.apiKey = k;
    msg.textContent = 'Testing key…';
    try {
      await yt('channels', { part: 'id', forHandle: '@YouTube' });
      LS.set('apiKey', k);
      msg.textContent = 'Key works and is saved.';
      renderMain();
    } catch (e) {
      state.apiKey = prev;
      msg.textContent = e.message;
    }
  };
  modal.querySelector('#export').onclick = () => exportChannels(state.curations);
  modal.querySelector('#import').onclick = () => { closeModal(); pickImportFile(); };
}

/* ---------- Import / export ---------- */
// Exports channels and their creator lists (not videos or watch history) as a JSON file.
function exportChannels(curations) {
  if (!curations.length) { toast('There are no channels to export yet.'); return; }
  const ids = new Set(curations.flatMap(c => c.creatorIds));
  const creators = {};
  for (const id of ids) {
    const c = state.creators[id];
    if (c) creators[id] = { id: c.id, title: c.title, handle: c.handle, thumb: c.thumb, uploadsId: c.uploadsId, videoCount: c.videoCount };
  }
  const data = {
    app: 'curated-channels', version: 1, exportedAt: new Date().toISOString(),
    curations: curations.map(c => ({ name: c.name, creatorIds: c.creatorIds.filter(id => creators[id]) })),
    creators,
  };
  const label = curations.length === 1
    ? curations[0].name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'channel'
    : 'all-channels';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = `curated-channels-${label}-${ptDate()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(curations.length === 1 ? `Exported “${curations[0].name}”.` : `Exported ${curations.length} channels.`);
}

function pickImportFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = () => { if (input.files[0]) importChannels(input.files[0]); };
  input.click();
}

// Adds the file's channels. A channel with the same name as one you have gets
// the new creators merged in; nothing you already have is removed.
async function importChannels(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
    if (data.app !== 'curated-channels' || !Array.isArray(data.curations)) throw new Error();
  } catch {
    toast("That file isn't a Curated Channels export.", true);
    return;
  }
  const validId = id => typeof id === 'string' && /^UC[\w-]{22}$/.test(id);
  let newCreators = 0, created = 0, merged = 0, firstId = null;
  for (const [id, c] of Object.entries(data.creators || {})) {
    if (!validId(id) || state.creators[id] || !c || typeof c !== 'object') continue;
    state.creators[id] = {
      id, title: String(c.title || id), handle: String(c.handle || ''), thumb: String(c.thumb || ''),
      uploadsId: typeof c.uploadsId === 'string' && /^UU[\w-]{22}$/.test(c.uploadsId) ? c.uploadsId : 'UU' + id.slice(2),
      videoCount: Number(c.videoCount) || 0, complete: false, syncedAt: 0,
    };
    newCreators++;
  }
  for (const cur of data.curations) {
    const name = String(cur?.name || '').trim();
    if (!name) continue;
    const ids = (Array.isArray(cur.creatorIds) ? cur.creatorIds : []).filter(id => validId(id) && state.creators[id]);
    const existing = state.curations.find(c => c.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      ids.forEach(id => { if (!existing.creatorIds.includes(id)) existing.creatorIds.push(id); });
      merged++;
      firstId = firstId || existing.id;
    } else {
      const c = { id: uid(), name, creatorIds: [...new Set(ids)] };
      state.curations.push(c);
      created++;
      firstId = firstId || c.id;
    }
  }
  if (!firstId) { toast('That file has no channels in it.', true); return; }
  save();
  const parts = [];
  if (created) parts.push(`added ${created} new ${created === 1 ? 'channel' : 'channels'}`);
  if (merged) parts.push(`merged into ${merged} existing ${merged === 1 ? 'channel' : 'channels'}`);
  if (newCreators) parts.push(`${newCreators} new ${newCreators === 1 ? 'creator' : 'creators'}`);
  toast(`Import done: ${parts.join(', ')}.` +
    (state.apiKey ? '' : ' Add your API key in Settings to download their videos.'));
  selectCuration(firstId);
}

function showSearchHelp() {
  const rows = [
    ['second brain', 'Videos with all the words first, then videos with some of them.'],
    ['"second brain"', 'Exact phrase. Only videos that contain it.'],
    ['-beginner', 'Leaves out videos with this word. Works with phrases too: -"for beginners".'],
    ['obsidian OR notion', 'Either word.'],
    ['ai AND agents', 'Both words.'],
    ['"second brain" (obsidian OR notion) -beginner', 'Group with parentheses. Here: the phrase, plus Obsidian or Notion, but not “beginner”.'],
  ];
  const modal = openModal(`
    <h2>Search tips</h2>
    <table class="tips">${rows.map(([ex, what]) => `
      <tr><td><button class="example" data-q="${esc(ex)}">${esc(ex)}</button></td><td>${esc(what)}</td></tr>`).join('')}
    </table>
    <div class="help" style="margin-top:14px">
      Type AND and OR in capitals. Once a search uses AND, OR or parentheses, every word is required
      unless it's joined with OR, just like Google.<br>
      Search looks in titles, tags and descriptions. Click an example to try it.
    </div>`);
  modal.querySelectorAll('.example').forEach(b => b.onclick = () => {
    closeModal();
    const s = document.getElementById('search');
    s.value = b.dataset.q;
    s.dispatchEvent(new Event('input'));
    s.focus();
  });
}

/* ---------- Versions ---------- */
function renderVersion() {
  const b = document.getElementById('version');
  if (!b) return;
  b.textContent = `v${APP_VERSION} · What's new`;
  b.onclick = () => showWhatsNew(null);
}

// sinceVersion = the version the person last saw; null shows the full history.
function showWhatsNew(sinceVersion) {
  const entries = CHANGELOG.filter(e => cmpVersion(e.version, APP_VERSION) <= 0);
  const fresh = e => sinceVersion && cmpVersion(e.version, sinceVersion) > 0;
  openModal(`
    <h2>${sinceVersion ? `Updated to v${esc(APP_VERSION)}` : "What's new"}</h2>
    <div class="changelog">${entries.map(e => `
      <h3>v${esc(e.version)} <span class="muted">${esc(e.date)}</span>${fresh(e) ? '<span class="new">NEW</span>' : ''}</h3>
      <ul>${e.changes.map(c => `<li>${esc(c)}</li>`).join('')}</ul>`).join('')}
    </div>
    <div style="margin-top:18px"><a href="https://github.com/9ballrider/curated-channels/releases" target="_blank" rel="noopener noreferrer">All releases on GitHub</a></div>`);
}

// Shows the "What's new" note once after an update. New users skip it.
function announceUpdate() {
  const seen = LS.get('seenVersion', null);
  LS.set('seenVersion', APP_VERSION);
  if (seen && cmpVersion(APP_VERSION, seen) > 0) showWhatsNew(seen);
}

let lastUpdateCheck = 0;
async function checkForUpdate() {
  if (Date.now() - lastUpdateCheck < 5 * 60 * 1000) return;
  lastUpdateCheck = Date.now();
  try {
    const r = await fetch('version.txt', { cache: 'no-store' });
    if (!r.ok) return;
    const latest = (await r.text()).trim();
    if (!/^\d+\.\d+\.\d+$/.test(latest) || cmpVersion(latest, APP_VERSION) <= 0) return;
    const bar = document.getElementById('update-banner');
    bar.innerHTML = `<span>Version ${esc(latest)} is available.</span>
      <button class="btn primary" id="update-reload">Reload</button>
      <button class="btn ghost" id="update-later">Later</button>`;
    bar.classList.remove('hidden');
    bar.querySelector('#update-reload').onclick = () => location.reload();
    bar.querySelector('#update-later').onclick = () => bar.classList.add('hidden');
  } catch { /* offline: try again later */ }
}

/* ---------- Start ---------- */
renderVersion();
setInterval(checkForUpdate, 30 * 60 * 1000);
window.addEventListener('focus', checkForUpdate);
document.getElementById('new-curation').onclick = () => {
  if (!state.apiKey) { openSettings(); return; }
  newCuration();
};
document.getElementById('open-settings').onclick = openSettings;
const importBtn = document.getElementById('import-channels');
const exportAllBtn = document.getElementById('export-all');
if (importBtn) importBtn.onclick = pickImportFile;
if (exportAllBtn) exportAllBtn.onclick = () => exportChannels(state.curations);
renderQuota();
renderSidebar();
if (state.activeId && activeCuration()) selectCuration(state.activeId);
else { state.activeId = state.curations[0]?.id || null; if (state.activeId) selectCuration(state.activeId); else renderMain(); }
announceUpdate();
