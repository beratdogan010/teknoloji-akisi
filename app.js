/* Çalışma ortamı: eklenti (haberler sitelerden doğrudan çekilir) ya da web (GitHub'da toplanan data/feeds.json okunur) */
const IS_EXT = /^(chrome|moz)-extension:$/.test(location.protocol);
const IS_HOSTED = !IS_EXT && /^https?:$/.test(location.protocol);

let FIELDS = [], SOURCES = [], srcById = {};
/* Beslemeyi tarayıcının okuyabileceği biçime çeviren ücretsiz servisler */
const FEEDRAPP = u => 'https://feedrapp.info/?num=20&q=' + encodeURIComponent(u);
const RSS2JSON = u => 'https://api.rss2json.com/v1/api.json?rss_url=' + encodeURIComponent(u);

const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const ACAD_MAX_AGE_MS = 120 * 24 * 3600 * 1000;  // dergiler, özellikle Türkçe olanlar, daha seyrek yayın yapıyor
const maxAge = srcId => (srcById[srcId] && srcById[srcId].cat === 'acad') ? ACAD_MAX_AGE_MS : MAX_AGE_MS;
const MAX_ITEMS = 1000;   // konu başına
const PER_SOURCE = 20;
const CONCURRENCY = 10;
const TIMEOUT_MS = 12000;
const ACAD_TIMEOUT_MS = 25000;

/* ---------- Kalıcı durum (localStorage) ---------- */
function load(key, def) {
  try { const v = localStorage.getItem('ta_' + key); return v ? JSON.parse(v) : def; }
  catch { return def; }
}
function save(key, val) {
  try { localStorage.setItem('ta_' + key, JSON.stringify(val)); } catch {}
}

const state = {
  shown: new Map(),            // ekranda gösterilen haberler
  pending: new Map(),          // gelen ama henüz eklenmemiş yeni haberler
  read: new Set(load('read', [])),
  hidden: new Set(load('hidden', [])),
  cat: load('cat', 'tech'),
  lang: load('lang', 'all'),
  field: load('field', 'cs'),
  unreadOnly: load('unreadOnly', false),
  interval: load('interval', 10),
  srcStatus: {},
  lastUpdate: null,
  nextUpdate: null,
  loading: false,
  methodPref: load('method', {}),
  acadOn: new Set(load('acadOn', [])),            // takip edilen akademi alt başlıkları
  acadInterval: load('acadInterval', 120),        // akademi güncelleme sıklığı (dk)
  lastAcad: load('lastAcad', 0)
};

for (const it of load('cache', [])) state.shown.set(it.id, it);

/* ---------- Ağ ---------- */
async function fetchText(url, timeout = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store', credentials: 'omit' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally { clearTimeout(t); }
}

/* Sıra: doğrudan → feedrapp → rss2json. Çalışan yol her adres için hatırlanır.
   rss2json kısa sürede çok sayıda yeni beslemeyi reddettiği için ona istekler sırayla ve aralıklı gider. */
let rss2jsonChain = Promise.resolve();
function rss2jsonQueue(fn) {
  const p = rss2jsonChain.then(fn);
  rss2jsonChain = p.catch(() => {}).then(() => new Promise(r => setTimeout(r, 1500)));
  return p;
}
async function fetchVia(key, url, parser, isRss) {
  const base = isRss ? ['direct', 'feedrapp', 'rss2json'] : ['direct'];
  const pref = state.methodPref[key];
  const methods = base.includes(pref) ? [pref, ...base.filter(m => m !== pref)] : base;
  let lastErr;
  for (const m of methods) {
    try {
      const text = m === 'direct' ? await fetchText(url)
                 : m === 'feedrapp' ? await fetchText(FEEDRAPP(url))
                 : await rss2jsonQueue(() => fetchText(RSS2JSON(url)));
      const items = m === 'rss2json' ? parseRss2json(text) : m === 'feedrapp' ? parseFeedrapp(text) : parser(text);
      if (!items.length) throw new Error('Boş içerik');
      if (state.methodPref[key] !== m) {
        state.methodPref[key] = m;
        save('method', state.methodPref);
      }
      return items;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Ulaşılamadı');
}

async function fetchSource(src) {
  if (src.type !== 'acad') return fetchVia(src.id, src.url, t => parse(src, t), src.type === 'rss');
  const jobs = [fetchOpenAlex(src, 'en'), fetchOpenAlex(src, 'pre')];
  if (!src.q && !src.sel.startsWith('f')) jobs.push(fetchOpenAlex(src, 'tr'));
  const res = await Promise.allSettled(jobs);
  const items = res.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
  if (!items.length) {
    const fail = res.find(r => r.status === 'rejected');
    throw fail ? fail.reason : new Error('Boş içerik');
  }
  return items;
}

/* OpenAlex tarayıcıdan doğrudan erişilebilir.
   en: İngilizce dergi makaleleri (önce çekirdek dergiler), tr: Türkçe dergi makaleleri, pre: arXiv ön baskıları */
const ARXIV_SOURCE = 'S4306400194';
function oaUrl(src, kind, strict) {
  const today = new Date().toISOString().slice(0, 10);
  const f = [src.sel.startsWith('f') ? 'primary_topic.field.id:' + src.sel.slice(1)
                                     : 'primary_topic.subfield.id:' + src.sel,
             'to_publication_date:' + today];
  if (kind === 'pre') f.push('primary_location.source.id:' + ARXIV_SOURCE);
  else f.push('language:' + kind, 'type:article',
              strict ? 'primary_location.source.is_core:true' : 'primary_location.source.type:journal');
  if (src.q && kind !== 'tr') f.push('title_and_abstract.search:' + encodeURIComponent(src.q));
  return 'https://api.openalex.org/works?filter=' + f.join(',') +
         '&sort=publication_date:desc&per_page=15' +
         '&select=id,doi,title,publication_date,primary_location,abstract_inverted_index';
}
async function fetchOpenAlex(src, kind) {
  const get = async strict => parseOpenAlex(await fetchText(oaUrl(src, kind, strict), ACAD_TIMEOUT_MS))
    .map(i => ({ ...i, lang: kind === 'tr' ? 'tr' : 'en', venue: kind === 'pre' ? 'arXiv ön baskı' : i.venue }));
  if (kind === 'en') {
    try { const r = await get(true); if (r.length) return r; } catch {}
  }
  return get(false);
}
function parseOpenAlex(text) {
  const d = JSON.parse(text);
  return (d.results || []).map(w => {
    let abs = '';
    if (w.abstract_inverted_index) {
      const words = [];
      for (const [word, pos] of Object.entries(w.abstract_inverted_index)) for (const p of pos) words[p] = word;
      abs = words.filter(Boolean).join(' ');
    }
    const loc = w.primary_location || {};
    return {
      title: plain(w.title || ''),
      link: w.doi || loc.landing_page_url || w.id,
      date: toTime(w.publication_date),
      summary: plain(abs),
      venue: loc.source ? loc.source.display_name : '',
      dateOnly: true
    };
  });
}

async function runPool(list, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < list.length) await fn(list[i++]);
  }));
}

function parseFeedrapp(text) {
  const d = JSON.parse(text);
  const entries = d.responseData && d.responseData.feed && d.responseData.feed.entries;
  if (!entries) throw new Error('feedrapp hatası');
  return entries.map(e => ({
    title: plain(e.title),
    link: e.link,
    date: toTime(e.publishedDate),
    summary: plain(e.contentSnippet) || plain(e.content)
  }));
}

function parseRss2json(text) {
  const data = JSON.parse(text);
  if (data.status !== 'ok') throw new Error(data.message || 'rss2json hatası');
  return data.items.map(it => ({
    title: plain(it.title),
    link: it.link,
    date: toTime(String(it.pubDate || '').replace(' ', 'T') + 'Z'),
    summary: plain(it.description) || plain(it.content)
  }));
}

/* ---------- Ayrıştırma ---------- */
function tag(el, names) {
  for (const n of names) {
    const found = el.getElementsByTagName(n)[0];
    if (found && found.textContent.trim()) return found.textContent.trim();
  }
  return '';
}

function plain(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const s = (doc.body.textContent || '').replace(/\s+/g, ' ').trim()
    .replace(/^arXiv:\S+\s+Announce Type:\s*\S+\s*Abstract:\s*/i, '');
  return s.length > 220 ? s.slice(0, 217).trimEnd() + '…' : s;
}

/* Açıklama için alanları sırayla dener; HTML temizlendikten sonra boş kalmayan ilk metni alır. */
function firstPlain(el, names) {
  for (const n of names) {
    for (const node of el.getElementsByTagName(n)) {
      const s = plain(node.textContent);
      if (s) return s;
    }
  }
  return '';
}

function toTime(v) {
  const t = new Date(v).getTime();
  if (isNaN(t)) return Date.now();
  return Math.min(t, Date.now());
}

function parse(src, text) {
  if (src.type === 'hn') {
    return JSON.parse(text).hits.map(h => ({
      title: h.title,
      link: h.url || 'https://news.ycombinator.com/item?id=' + h.objectID,
      date: h.created_at_i * 1000,
      summary: (h.points || 0) + ' puan · ' + (h.num_comments || 0) + ' yorum'
    }));
  }
  if (src.type === 'devto') {
    return JSON.parse(text).map(a => ({
      title: a.title, link: a.url, date: toTime(a.published_at), summary: plain(a.description)
    }));
  }
  if (src.type === 'lobsters') {
    return JSON.parse(text).map(s => ({
      title: s.title, link: s.url || s.short_id_url, date: toTime(s.created_at),
      summary: (s.tags || []).join(', ')
    }));
  }
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Geçersiz XML');
  const rss = [...doc.getElementsByTagName('item')];
  if (rss.length) {
    return rss.map(it => ({
      title: plain(tag(it, ['title'])),
      link: tag(it, ['link', 'guid']),
      date: toTime(tag(it, ['pubDate', 'dc:date', 'published'])),
      summary: firstPlain(it, ['description', 'content:encoded', 'media:description', 'summary', 'content'])
    }));
  }
  return [...doc.getElementsByTagName('entry')].map(en => {
    const links = [...en.getElementsByTagName('link')];
    const l = links.find(x => !x.getAttribute('rel') || x.getAttribute('rel') === 'alternate') || links[0];
    return {
      title: plain(tag(en, ['title'])),
      link: l ? l.getAttribute('href') : '',
      date: toTime(tag(en, ['published', 'updated'])),
      summary: firstPlain(en, ['summary', 'content', 'media:description'])
    };
  });
}

/* ---------- Güncelleme ---------- */
function addItems(src, items, direct) {
  const limit = src.type === 'acad' ? 3 * PER_SOURCE : PER_SOURCE;
  items = items.sort((a, b) => b.date - a.date).slice(0, limit);
  for (const raw of items) {
    if (!raw.title || !raw.link) continue;
    const id = raw.link;
    if (state.shown.has(id) || state.pending.has(id)) continue;
    if (Date.now() - raw.date > maxAge(src.id)) continue;
    const item = { id, title: raw.title, link: raw.link, date: raw.date, summary: raw.summary || '',
                   venue: raw.venue || '', lang: raw.lang || src.lang, dateOnly: !!raw.dateOnly, src: src.id };
    if (direct) state.shown.set(id, item);
    else state.pending.set(id, item);
  }
  return items.length;
}

async function loadSource(src, direct) {
  state.srcStatus[src.id] = { s: 'loading' };
  renderChips();
  try {
    const n = addItems(src, await fetchSource(src), direct);
    state.srcStatus[src.id] = { s: 'ok', n };
  } catch (e) {
    state.srcStatus[src.id] = { s: 'err', msg: e.name === 'AbortError' ? 'Zaman aşımı' : e.message };
  }
  renderChips();
  if (direct) render();
}

/* Web sürümü: GitHub'daki görevin topladığı hazır dosyayı okur */
async function loadFeedsJson(direct) {
  const rss = SOURCES.filter(s => s.cat !== 'acad');
  for (const src of rss) state.srcStatus[src.id] = { s: 'loading' };
  renderChips();
  try {
    const d = JSON.parse(await fetchText('data/feeds.json?t=' + Date.now()));
    state.dataTime = Date.parse(d.generated);
    for (const src of rss) {
      const r = d.sources[src.id];
      if (!r || !r.ok) { state.srcStatus[src.id] = { s: 'err', msg: r ? r.err : 'Veri yok' }; continue; }
      state.srcStatus[src.id] = { s: 'ok', n: addItems(src, r.items, direct) };
    }
  } catch (e) {
    for (const src of rss) state.srcStatus[src.id] = { s: 'err', msg: 'Haber dosyası okunamadı' };
  }
  renderChips();
  if (direct) render();
}

const acadDue = () => Date.now() - state.lastAcad >= state.acadInterval * 60000;

/* initial: sayfa ilk açıldı, haberler doğrudan eklenir. force: Yenile düğmesi, akademi de beklemeden güncellenir. */
async function refresh(initial, force) {
  if (state.loading) return;
  state.loading = true;
  updateStatus();

  const withAcad = force || acadDue();
  const list = SOURCES.filter(s => s.cat === 'acad' ? withAcad && state.acadOn.has(s.id) : !IS_HOSTED);
  await Promise.all([
    IS_HOSTED ? loadFeedsJson(initial) : null,
    runPool(list, CONCURRENCY, src => loadSource(src, initial))
  ]);
  if (withAcad && state.acadOn.size) {
    state.lastAcad = Date.now();
    save('lastAcad', state.lastAcad);
  }

  state.loading = false;
  state.lastUpdate = Date.now();
  prune();
  persist();
  render();
  scheduleNext();
}

function prune() {
  const now = Date.now();
  const byCat = {};
  for (const i of state.shown.values()) {
    const src = srcById[i.src];
    if (!src || now - i.date > maxAge(i.src)) continue;
    (byCat[src.cat] = byCat[src.cat] || []).push(i);
  }
  const arr = Object.values(byCat).flatMap(l => l.sort((a, b) => b.date - a.date).slice(0, MAX_ITEMS));
  state.shown = new Map(arr.map(i => [i.id, i]));
}

function persist() {
  save('cache', [...state.shown.values()]);
  save('read', [...state.read].slice(-1500));
}

function showPending() {
  for (const [id, it] of state.pending) state.shown.set(id, it);
  state.pending.clear();
  prune();
  persist();
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let timer = null;
let missedWhileHidden = false;
function scheduleNext() {
  clearTimeout(timer);
  state.nextUpdate = Date.now() + state.interval * 60000;
  timer = setTimeout(() => {
    if (document.hidden) { missedWhileHidden = true; return; }
    refresh(false);
  }, state.interval * 60000);
  updateStatus();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && missedWhileHidden) { missedWhileHidden = false; refresh(false); }
});

/* ---------- Görünüm ---------- */
const rtf = new Intl.RelativeTimeFormat('tr', { numeric: 'auto' });
function ago(t) {
  const s = Math.round((t - Date.now()) / 1000);
  if (s > -60) return 'az önce';
  if (s > -3600) return rtf.format(Math.round(s / 60), 'minute');
  if (s > -86400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86400), 'day');
}

function dayLabel(t) {
  const d = new Date(t), today = new Date();
  const start = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86400000);
  if (diff === 0) return 'Bugün';
  if (diff === 1) return 'Dün';
  return d.toLocaleDateString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long' });
}

function hhmm(t) {
  return new Date(t).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
}


function visible(item) {
  const src = srcById[item.src];
  if (!src || src.cat !== state.cat) return false;
  if (src.cat === 'acad' ? !state.acadOn.has(src.id) : state.hidden.has(src.id)) return false;
  if (src.cat === 'acad' && src.field !== state.field) return false;
  if (state.lang !== 'all' && (item.lang || src.lang) !== state.lang) return false;
  if (state.unreadOnly && state.read.has(item.id)) return false;
  const q = document.getElementById('search').value.trim().toLocaleLowerCase('tr');
  if (q && !(item.title + ' ' + item.summary).toLocaleLowerCase('tr').includes(q)) return false;
  return true;
}

function render() {
  const list = document.getElementById('list');
  const items = [...state.shown.values()].filter(visible).sort((a, b) => b.date - a.date);
  list.replaceChildren();

  if (!items.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    const noAcad = state.cat === 'acad' &&
      !SOURCES.some(s => s.cat === 'acad' && s.field === state.field && state.acadOn.has(s.id));
    if (noAcad && !srcOpen) { srcOpen = true; save('srcOpen', true); applySrcToggle(true); }
    if (noAcad && document.body.classList.contains('compact')) setCompact(false);
    e.textContent = noAcad
      ? 'Bu alanda takip ettiğin alt başlık yok. Yukarıdaki alt başlıklardan takip etmek istediklerine tıkla; seçtiğin başlıkların makaleleri hemen yüklenir.'
      : state.loading ? 'Haberler getiriliyor…' : 'Gösterilecek haber yok.';
    list.append(e);
  }

  let lastDay = '';
  for (const it of items) {
    const label = dayLabel(it.date);
    if (label !== lastDay) {
      const h = document.createElement('div');
      h.className = 'day';
      h.textContent = label;
      list.append(h);
      lastDay = label;
    }
    const src = srcById[it.src];
    const card = document.createElement('article');
    card.className = 'item' + (state.read.has(it.id) ? ' read' : '');

    const meta = document.createElement('div');
    meta.className = 'meta';
    const s = document.createElement('span');
    s.className = 'src ' + src.lang;
    s.textContent = src.name;
    const time = document.createElement('span');
    time.dataset.t = it.date;
    if (it.dateOnly) time.dataset.d = '1';
    time.title = new Date(it.date).toLocaleString('tr-TR');
    time.textContent = timeText(it.date, it.dateOnly);
    meta.append(s);
    if (it.venue) {
      const v = document.createElement('span');
      v.textContent = ' · ' + it.venue;
      meta.append(v);
    }
    meta.append(time);

    const a = document.createElement('a');
    a.className = 'title';
    a.href = it.link;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = it.title;
    a.addEventListener('click', () => {
      state.read.add(it.id);
      card.classList.add('read');
      persist();
    });

    card.append(meta, a);
    if (it.summary) {
      const p = document.createElement('div');
      p.className = 'sum';
      p.textContent = it.summary;
      card.append(p);
    }
    list.append(card);
  }

  const bar = document.getElementById('newBar');
  const n = [...state.pending.values()].filter(visible).length;
  bar.style.display = n ? 'block' : 'none';
  bar.textContent = n + ' yeni haber · göster';
  updateStatus();
}

function renderChips() {
  const box = document.getElementById('chips');
  box.replaceChildren();
  for (const src of SOURCES) {
    if (src.cat !== state.cat) continue;
    if (src.cat === 'acad' && src.field !== state.field) continue;
    if (src.cat !== 'acad' && state.lang !== 'all' && src.lang !== state.lang) continue;
    const acad = src.cat === 'acad';
    const off = acad ? !state.acadOn.has(src.id) : state.hidden.has(src.id);
    const st = state.srcStatus[src.id] || {};
    const b = document.createElement('button');
    b.className = 'chip ' + (acad ? 'acad ' : '') + (off ? 'off' : (st.s || ''));
    b.title = off ? (acad ? 'Takip etmek için tıkla' : 'Göstermek için tıkla')
            : st.s === 'err' ? 'Ulaşılamadı: ' + st.msg
            : st.s === 'ok' ? st.n + ' kayıt alındı · ' + (acad ? 'takibi bırakmak' : 'gizlemek') + ' için tıkla'
            : st.s === 'loading' ? 'Yükleniyor' : (acad ? 'Takibi bırakmak için tıkla' : 'Gizlemek için tıkla');
    const dot = document.createElement('span');
    dot.className = 'dot';
    b.append(dot, (acad ? (off ? '+ ' : '✓ ') : '') + src.name);
    b.addEventListener('click', () => {
      if (acad) {
        if (state.acadOn.has(src.id)) state.acadOn.delete(src.id);
        else { state.acadOn.add(src.id); loadSource(src, true).then(() => { prune(); persist(); }); }
        save('acadOn', [...state.acadOn]);
      } else {
        state.hidden.has(src.id) ? state.hidden.delete(src.id) : state.hidden.add(src.id);
        save('hidden', [...state.hidden]);
      }
      renderChips();
      render();
    });
    box.append(b);
  }
}

function updateStatus() {
  const el = document.getElementById('status');
  if (state.loading) { el.textContent = 'Güncelleniyor…'; return; }
  if (!state.lastUpdate) { el.textContent = ''; return; }
  const left = Math.max(0, Math.round((state.nextUpdate - Date.now()) / 60000));
  let txt = (IS_HOSTED && state.dataTime ? 'Haberler ' + hhmm(state.dataTime) + ' itibarıyla · ' : '') +
            'Son güncelleme ' + hhmm(state.lastUpdate) +
            ' · sonraki ' + (left < 1 ? '1 dk içinde' : left + ' dk sonra');
  if (state.cat === 'acad') {
    const aLeft = Math.max(0, Math.ceil((state.lastAcad + state.acadInterval * 60000 - Date.now()) / 60000));
    txt = (state.lastAcad ? 'Akademi son güncelleme ' + hhmm(state.lastAcad) : 'Akademi henüz güncellenmedi') +
          ' · sonraki en geç ' + (aLeft + left) + ' dk sonra';
  }
  el.textContent = txt;
}

function timeText(t, dateOnly) {
  if (dateOnly) return ' · ' + new Date(t).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' });
  return ' · ' + hhmm(t) + ' · ' + ago(t);
}

function updateTimes() {
  document.querySelectorAll('[data-t]').forEach(el => {
    el.textContent = timeText(+el.dataset.t, el.dataset.d === '1');
  });
  updateStatus();
}

/* ---------- Olaylar ---------- */
function setLang(l) {
  state.lang = l;
  save('lang', l);
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.lang === l));
  renderChips();
  render();
}

function setCat(c) {
  state.cat = c;
  save('cat', c);
  document.querySelectorAll('#cats button').forEach(b => b.classList.toggle('on', b.dataset.cat === c));
  document.querySelector('h1').textContent =
    { tech: 'Teknoloji Akışı', sci: 'Bilim Akışı', acad: 'Akademi Akışı' }[c];
  document.getElementById('fieldRow').style.display = c === 'acad' ? '' : 'none';
  document.getElementById('interval').style.display = c === 'acad' ? 'none' : '';
  document.getElementById('acadInterval').style.display = c === 'acad' ? '' : 'none';
  applySrcToggle(srcOpen);
  renderChips();
  render();
}

function setField(f) {
  state.field = f;
  save('field', f);
  document.querySelectorAll('#fields button').forEach(b => b.classList.toggle('on', b.dataset.field === f));
  renderChips();
  render();
}

document.querySelectorAll('#cats button').forEach(b => b.addEventListener('click', () => setCat(b.dataset.cat)));
document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => setLang(b.dataset.lang)));
document.getElementById('search').addEventListener('input', render);
document.getElementById('newBar').addEventListener('click', showPending);
document.getElementById('refreshBtn').addEventListener('click', () => refresh(false, true));

const unread = document.getElementById('unreadOnly');
unread.checked = state.unreadOnly;
unread.addEventListener('change', () => { state.unreadOnly = unread.checked; save('unreadOnly', unread.checked); render(); });

const intervalSel = document.getElementById('interval');
intervalSel.value = String(state.interval);
intervalSel.addEventListener('change', () => {
  state.interval = +intervalSel.value;
  save('interval', state.interval);
  scheduleNext();
});

const acadSel = document.getElementById('acadInterval');
acadSel.value = String(state.acadInterval);
acadSel.addEventListener('change', () => {
  state.acadInterval = +acadSel.value;
  save('acadInterval', state.acadInterval);
  updateStatus();
});

const srcToggle = document.getElementById('srcToggle');
function applySrcToggle(open) {
  document.getElementById('chips').classList.toggle('closed', !open);
  const what = state.cat === 'acad' ? 'Alt başlıkları' : 'Kaynakları';
  srcToggle.textContent = what + (open ? ' gizle' : ' göster');
}
let srcOpen = load('srcOpen', false);
applySrcToggle(srcOpen);
srcToggle.addEventListener('click', () => {
  srcOpen = !srcOpen;
  save('srcOpen', srcOpen);
  applySrcToggle(srcOpen);
});

/* Telefonda yer açmak için: sadece konu sekmeleri kalır, diğer satırlar gizlenir */
const moreToggle = document.getElementById('moreToggle');
function setCompact(on) {
  document.body.classList.toggle('compact', on);
  moreToggle.textContent = on ? 'Seçenekler ▾' : 'Seçenekler ▴';
  save('compact', on);
}
setCompact(load('compact', window.innerWidth < 700));
moreToggle.addEventListener('click', () => setCompact(!document.body.classList.contains('compact')));

setInterval(updateTimes, 60000);

async function init() {
  const data = JSON.parse(await fetchText('sources.json'));
  FIELDS = data.fields;
  SOURCES = data.sources;
  srcById = Object.fromEntries(SOURCES.map(s => [s.id, s]));
  for (const f of FIELDS) {
    const b = document.createElement('button');
    b.dataset.field = f.id;
    b.textContent = f.name;
    b.addEventListener('click', () => setField(f.id));
    document.getElementById('fields').append(b);
  }
  setLang(state.lang);
  setField(state.field);
  setCat(state.cat);
  refresh(true);
}
init();
