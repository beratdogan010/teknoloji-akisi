/* Çalışma ortamı: eklenti (haberler sitelerden doğrudan çekilir) ya da web (GitHub'da toplanan data/feeds.json okunur) */
const IS_EXT = /^(chrome|moz)-extension:$/.test(location.protocol);
const IS_HOSTED = !IS_EXT && /^https?:$/.test(location.protocol);
/* Akademi verisi GitHub'daki görev tarafından API anahtarıyla toplanır; tarayıcılar OpenAlex'e istek göndermez */
const ACAD_DATA_URL = IS_HOSTED ? 'data/acad.json' : 'https://beratdogan010.github.io/teknoloji-akisi/data/acad.json';

let FIELDS = [], SOURCES = [], srcById = {};
/* Beslemeyi tarayıcının okuyabileceği biçime çeviren ücretsiz servisler */
const FEEDRAPP = u => 'https://feedrapp.info/?num=20&q=' + encodeURIComponent(u);
const RSS2JSON = u => 'https://api.rss2json.com/v1/api.json?rss_url=' + encodeURIComponent(u);

const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const ACAD_MAX_AGE_MS = 370 * 24 * 3600 * 1000;  // konferanslar yılda bir yapıldığı için önemli bildiriler son 1 yıldan seçiliyor
const HIGH_IMPACT = 4;                             // yüksek etkili yayın yeri eşiği (2 yıllık ortalama atıf)
const maxAge = srcId => (srcById[srcId] && srcById[srcId].cat === 'acad') ? ACAD_MAX_AGE_MS : MAX_AGE_MS;
const MAX_ITEMS = 1000;   // konu başına (akademide takip edilen her alt başlık için ayrıca 60)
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
  floor: {},                   // konu sınırı dolduğunda tutulan en eski haberin tarihi
  pending: new Map(),          // gelen ama henüz eklenmemiş yeni haberler
  read: new Set(load('read', [])),
  hidden: new Set(load('hidden', [])),
  cat: load('cat', 'tech'),
  lang: load('lang', 'all'),
  field: load('field', 'cs'),
  unreadOnly: load('unreadOnly', false),
  interval: IS_HOSTED ? 30 : 10,                  // otomatik güncelleme (dk): web 30, eklenti 10
  srcStatus: {},
  lastUpdate: null,
  nextUpdate: null,
  loading: false,
  methodPref: load('method', {}),
  acadOn: new Set(load('acadOn', [])),            // takip edilen akademi alt başlıkları
  acadSort: load('acadSort', 'score'),            // score: önem sırası, date: en yeni
  acadType: load('acadType', 'all'),              // all, journal, conference, preprint
  acadLevel: load('acadLevel', 'all'),
  acadPeriod: load('acadPeriod', 'all'),          // all, 1y, 5y, 10y            // all, high
  venues: load('venues', {}),                     // yayın yerlerinin etki değerleri
  acadInterval: 60,                               // akademi dosyası saatte bir kontrol edilir (dk)
  lastAcad: load('lastAcad', 0)
};

/* Eski sürümden kalan, yayın türü ve yayın yeri bilgisi olmayan akademi kayıtları atılır; süzgeçler bu bilgilere dayanıyor */
for (const it of load('cache', [])) if (!(it.dateOnly && !('vtype' in it))) state.shown.set(it.id, it);

/* ---------- Çeviri ----------
   Tarayıcının çeviri özelliği olmayan yerlerde (telefona eklenen kısayol gibi) başlık ve özetler sayfanın içinde çevrilir.
   Önce Google Çeviri'nin açık uç noktası, olmazsa MyMemory denenir. Çeviriler bu tarayıcıda saklanır, aynı metin tekrar gönderilmez. */
const TR_LANGS = [['auto', 'Otomatik'], ['en', 'İngilizce'], ['tr', 'Türkçe'], ['de', 'Almanca'], ['fr', 'Fransızca'], ['es', 'İspanyolca'],
                  ['it', 'İtalyanca'], ['ru', 'Rusça'], ['ar', 'Arapça'], ['ja', 'Japonca'], ['zh-CN', 'Çince']];
const tr = { on: load('trOn', false), from: load('trFrom', 'en'), to: load('trTo', 'tr'),
             cache: load('trCache', {}), busy: false, failed: new Set() };
const trKey = t => tr.from + '>' + tr.to + '|' + t;
function trNeeded(src) { return tr.on && tr.from !== tr.to && (tr.from === 'auto' ? src.lang !== tr.to : src.lang === tr.from); }
function trText(t) { return (t && tr.cache[trKey(t)]) || t; }
function trSaveCache() {
  const keys = Object.keys(tr.cache);
  if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 1500)) delete tr.cache[k];
  save('trCache', tr.cache);
}
async function trGoogle(texts) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=' + encodeURIComponent(tr.from) +
              '&tl=' + encodeURIComponent(tr.to) + '&q=' + encodeURIComponent(texts.join('\n'));
  const d = JSON.parse(await fetchText(url));
  const out = (d[0] || []).map(seg => seg[0] || '').join('').split('\n').map(x => x.trim());
  if (out.length !== texts.length) throw new Error('Çeviri eşleşmedi');
  return out;
}
async function trMyMemory(t) {
  const pair = (tr.from === 'auto' ? 'Autodetect' : tr.from) + '|' + tr.to;
  const d = JSON.parse(await fetchText('https://api.mymemory.translated.net/get?langpair=' + encodeURIComponent(pair) + '&q=' + encodeURIComponent(t)));
  const r = d.responseData && d.responseData.translatedText;
  if (!r || d.quotaFinished) throw new Error('Çeviri yok');
  return r;
}
/* Ekrandaki çevrilmemiş metinleri küçük gruplar hâlinde çevirir, bitince listeyi yeniden çizer */
async function translateVisible(items) {
  if (!tr.on || tr.busy) return;
  const need = [];
  for (const it of items.slice(0, 120)) {
    const src = it.src === 'search' ? SEARCH_SRC : srcById[it.src];
    if (!src || !trNeeded(src)) continue;
    for (const t of [it.title, it.summary]) {
      if (t && !tr.cache[trKey(t)] && !tr.failed.has(trKey(t)) && !need.includes(t)) need.push(t);
    }
  }
  if (!need.length) return;
  tr.busy = true;
  try {
    // istek adresi çok uzamasın diye metinler yaklaşık 1800 karakterlik gruplara bölünür
    for (let i = 0, j; i < need.length; i = j) {
      let len = 0;
      for (j = i; j < need.length && (j === i || len + need[j].length < 1800); j++) len += Math.min(need[j].length, 600);
      const part = need.slice(i, j).map(t => t.replace(/\s+/g, ' ').slice(0, 600));
      let res;
      try { res = await trGoogle(part); }
      catch {
        res = [];
        for (const t of part) { try { res.push(await trMyMemory(t)); } catch { res.push(null); } }
      }
      part.forEach((t, k) => {
        const key = trKey(need[i + k]);
        if (res[k]) tr.cache[key] = res[k]; else tr.failed.add(key);
      });
      trSaveCache();
      render();
    }
  } finally { tr.busy = false; }
}
/* Çeviri açıkken haber bağlantısı Google Çeviri üzerinden, sayfa çevrilmiş olarak açılır */
function trLink(src, link) {
  if (!trNeeded(src) || !/^https?:/.test(link)) return link;
  return 'https://translate.google.com/translate?sl=' + encodeURIComponent(tr.from) + '&tl=' + encodeURIComponent(tr.to) + '&u=' + encodeURIComponent(link);
}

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
  return fetchVia(src.id, src.url, t => parse(src, t), src.type === 'rss');
}

/* Akademi araması: aranan konu kullanıcının kendi bağlantısından, anahtarsız olarak OpenAlex'in tamamında aranır.
   Anahtarsız kota ağ başına günde yaklaşık 100 aramadır; bu yüzden her tuşta değil, Enter ya da düğmeyle aranır. */
const SEARCH_SRC = { id: 'search', cat: 'acad', name: 'OpenAlex araması', lang: 'en' };
const PERIOD_DAYS = { '1y': 365, '5y': 1826, '10y': 3652 };

/* Süzgeçler aramanın kendisine eklenir; böylece "sadece konferans", "yüksek etkili" ya da "son 5 yıl" seçildiğinde
   OpenAlex'in tamamında bu koşullara uyan yayınlar aranır, sadece gelen sonuçların içinde süzülmez */
const serverSort = () => ({ date: 'publication_date:desc', cites: 'cited_by_count:desc' }[state.acadSort] || '');
function searchUrl(q, page, author) {
  const f = ['to_publication_date:' + new Date().toISOString().slice(0, 10)];
  const days = PERIOD_DAYS[state.acadPeriod];
  if (days) f.push('from_publication_date:' + new Date(Date.now() - days * 864e5).toISOString().slice(0, 10));
  if (state.lang !== 'all') f.push('language:' + state.lang);
  if (state.acadType === 'journal') f.push('type:article', 'primary_location.source.type:journal');
  else if (state.acadType === 'conference') f.push('type:article|conference-paper', 'primary_location.source.type:conference');
  else if (state.acadType === 'preprint') f.push('type:preprint');
  else f.push('type:article|conference-paper|preprint');
  if (state.acadLevel === 'high') f.push('primary_location.source.is_core:true');
  if (author) f.push('authorships.author.id:' + author.id);
  const sort = serverSort();
  return 'https://api.openalex.org/works?' + (author ? '' : 'search=' + encodeURIComponent(q) + '&') + 'filter=' + f.join(',') +
    (sort ? '&sort=' + sort : '') + '&per_page=50&page=' + page +
    '&select=id,doi,title,publication_date,cited_by_count,primary_location,abstract_inverted_index,language,type';
}

function parseWorks(d) {
  return (d.results || []).filter(w => w.title && w.publication_date).map((w, i) => {
    const loc = w.primary_location || {};
    const src = loc.source || {};
    let abs = '';
    if (w.abstract_inverted_index) {
      const words = [];
      for (const [word, pos] of Object.entries(w.abstract_inverted_index)) for (const p of pos) words[p] = word;
      abs = words.filter(Boolean).join(' ');
    }
    const vid = (src.id || '').split('/').pop();
    const pre = w.type === 'preprint' || src.type === 'repository';
    const link = w.doi || loc.landing_page_url || w.id;
    return { id: link, link, title: plain(w.title), date: toTime(w.publication_date), summary: plain(abs),
             venue: pre && vid === 'S4306400194' ? 'arXiv ön baskı' : (src.display_name || ''), venueId: vid,
             vtype: pre ? 'preprint' : (src.type || ''), core: !!src.is_core, cites: w.cited_by_count || 0,
             lang: w.language === 'tr' ? 'tr' : 'en', dateOnly: true, src: 'search', rank: i };
  });
}

/* Yazar araması: ad önce OpenAlex'in yazar listesinde aranır, kullanıcı doğru kişiyi seçince o kişinin yayınları getirilir */
async function findAuthors(q) {
  q = (q || '').trim();
  if (!q) return;
  state.search = { q, pick: true, loading: true, items: [], authors: [] };
  render();
  try {
    const d = JSON.parse(await fetchText('https://api.openalex.org/authors?search=' + encodeURIComponent(q) +
      '&per_page=10&select=id,display_name,works_count,cited_by_count,last_known_institutions', ACAD_TIMEOUT_MS));
    const authors = (d.results || []).map(a => ({ id: a.id.split('/').pop(), name: a.display_name, works: a.works_count || 0,
      cites: a.cited_by_count || 0, inst: ((a.last_known_institutions || [])[0] || {}).display_name || '' }));
    state.search = { q, pick: true, items: [], authors };
  } catch (e) {
    state.search = { q, pick: true, items: [], authors: [], err: /HTTP 429/.test(e.message)
      ? 'Bu internet bağlantısı için günlük ücretsiz arama hakkı doldu. Hak her gece 03:00\'te yenilenir.'
      : 'Arama yapılamadı (' + (e.name === 'AbortError' ? 'zaman aşımı' : e.message) + '). Bağlantını kontrol edip tekrar dene.' };
  }
  render();
}

async function runSearch(q, more, author) {
  q = (q || '').trim();
  if (!q) return;
  if (!author && state.search && state.search.q === q) author = state.search.author;
  if (!author && oaMode.value === 'author') { findAuthors(q); return; }
  const prev = more && state.search && state.search.q === q ? state.search : null;
  const page = prev ? prev.page + 1 : 1;
  state.search = { q, author, items: prev ? prev.items : [], total: prev ? prev.total : 0, page: page - 1, loading: true };
  render();
  try {
    const d = JSON.parse(await fetchText(searchUrl(q, page, author), ACAD_TIMEOUT_MS));
    const offset = prev ? prev.items.length : 0;
    const fresh = parseWorks(d).map(it => ({ ...it, rank: it.rank + offset }));
    const seen = new Set((prev ? prev.items : []).map(i => i.id));
    const items = (prev ? prev.items : []).concat(fresh.filter(i => !seen.has(i.id)));
    // Yayın yerlerinin etki değerleri: elimizde olmayanlar tek sorguyla alınır
    const need = [...new Set(fresh.map(i => i.venueId).filter(v => v && !state.venues[v]))].slice(0, 50);
    if (need.length) {
      try {
        const v = JSON.parse(await fetchText('https://api.openalex.org/sources?filter=openalex:' + need.join('|') +
          '&per_page=50&select=id,summary_stats', ACAD_TIMEOUT_MS));
        for (const r of v.results || []) state.venues[r.id.split('/').pop()] = { m: (r.summary_stats || {})['2yr_mean_citedness'] || 0, t: Date.now() };
        save('venues', state.venues);
      } catch {}
    }
    state.search = { q, author, items, total: (d.meta || {}).count || items.length, page, sort: serverSort() };
  } catch (e) {
    const quota = /HTTP 429/.test(e.message);
    state.search = { q, author, items: prev ? prev.items : [], total: prev ? prev.total : 0, page: page - 1, err: quota
      ? 'Bu internet bağlantısı için günlük ücretsiz arama hakkı doldu. Hak her gece 03:00\'te yenilenir.'
      : 'Arama yapılamadı (' + (e.name === 'AbortError' ? 'zaman aşımı' : e.message) + '). Bağlantını kontrol edip tekrar dene.' };
  }
  render();
}
function closeSearch() {
  state.search = null;
  document.getElementById('search').value = '';
  render();
}

/* Önem puanı: yayın yerinin etkisi + atıf sayısı + yenilik */
function score(it) {
  if (it.src === 'search') {
    const v = state.venues[it.venueId];
    return 1.2 * (v ? Math.log1p(v.m) : 0) + Math.log1p(it.cites || 0) + (it.core ? 0.5 : 0);
  }
  const v = state.venues[it.venueId];
  const venue = v ? Math.log1p(v.m) : 0;
  const cites = Math.log1p(it.cites || 0);
  const fresh = Math.exp(-(Date.now() - it.date) / (60 * 864e5));
  return 1.2 * venue + cites + 1.5 * fresh + (it.core ? 0.5 : 0);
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
  const limit = src.type === 'acad' ? 5 * PER_SOURCE : PER_SOURCE;
  items = items.sort((a, b) => b.date - a.date).slice(0, limit);
  // Konu sınırına takılıp silinecek kadar eski haberler hiç eklenmez; ekranda gösterilenlerden eski olanlar
  // "yeni haber" sayılmaz, doğrudan yerine eklenir (yalnızca en üsttekinden yeni olanlar düğmeyle gösterilir)
  const floor = state.floor[src.cat] || 0;
  let newest = 0;
  for (const i of state.shown.values()) if (i.date > newest && (srcById[i.src] || {}).cat === src.cat) newest = i.date;
  for (const raw of items) {
    if (!raw.title || !raw.link) continue;
    const id = raw.link;
    const known = state.shown.get(id) || state.pending.get(id);
    if (known) {
      if (raw.cites != null) known.cites = raw.cites;
      if (raw.summary && !known.summary) known.summary = raw.summary;
      for (const k of ['vtype', 'venueId', 'venue']) if (raw[k] && !known[k]) known[k] = raw[k];
      if (raw.core) known.core = true;
      continue;
    }
    if (Date.now() - raw.date > maxAge(src.id) || raw.date < floor) continue;
    const item = { id, title: raw.title, link: raw.link, date: raw.date, summary: raw.summary || '',
                   venue: raw.venue || '', lang: raw.lang || src.lang, dateOnly: !!raw.dateOnly, src: src.id,
                   venueId: raw.venueId || '', vtype: raw.vtype || '', core: !!raw.core, cites: raw.cites || 0 };
    if (direct || raw.date <= newest) state.shown.set(id, item);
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

/* Akademi: hazır dosyadan yalnızca takip edilen alt başlıklar eklenir; dosya bellekte tutulur,
   yeni bir alt başlık takibe alınınca yeniden indirilmeden eklenir */
async function getAcadData(force) {
  if (!state.acadData || force) {
    state.acadData = JSON.parse(await fetchText(ACAD_DATA_URL + '?t=' + Date.now(), ACAD_TIMEOUT_MS));
    state.lastAcad = Date.now();
    save('lastAcad', state.lastAcad);
    Object.assign(state.venues, Object.fromEntries(
      Object.entries(state.acadData.venues || {}).map(([id, m]) => [id, { m, t: Date.now() }])));
    save('venues', state.venues);
  }
  return state.acadData;
}
async function loadAcad(srcs, direct, force) {
  if (!srcs.length) return;
  for (const src of srcs) state.srcStatus[src.id] = { s: 'loading' };
  renderChips();
  try {
    const d = await getAcadData(force);
    for (const src of srcs) {
      const r = d.sources[src.id];
      if (!r || !r.ok) { state.srcStatus[src.id] = { s: 'err', msg: r ? r.err : 'Veri yok' }; continue; }
      state.srcStatus[src.id] = { s: 'ok', n: addItems(src, r.items.map(i => ({ ...i, dateOnly: true })), direct) };
    }
    state.acadTime = Date.parse(d.generated);
  } catch (e) {
    for (const src of srcs) state.srcStatus[src.id] = { s: 'err', msg: 'Akademi dosyası okunamadı' };
  }
  renderChips();
  if (direct) render();
}

const acadDue = () => Date.now() - state.lastAcad >= state.acadInterval * 60000;

/* initial: haberler doğrudan listeye eklenir (sayfa ilk açıldığında, uygulamaya geri dönüldüğünde ya da sayfa başındayken).
   force: Yenile düğmesi, akademi de beklemeden güncellenir. */
async function refresh(initial, force) {
  if (state.loading) return;
  state.loading = true;
  updateStatus();

  const withAcad = force || acadDue();
  const list = IS_HOSTED ? [] : SOURCES.filter(s => s.cat !== 'acad');
  const acad = withAcad ? SOURCES.filter(s => s.cat === 'acad' && state.acadOn.has(s.id)) : [];
  await Promise.all([
    IS_HOSTED ? loadFeedsJson(initial) : null,
    runPool(list, CONCURRENCY, src => loadSource(src, initial)),
    loadAcad(acad, initial, withAcad)
  ]);
  if (withAcad && state.acadOn.size) {
    state.lastAcad = Date.now();
    save('lastAcad', state.lastAcad);
  }
  if (initial && state.pending.size) {
    for (const [id, it] of state.pending) state.shown.set(id, it);
    state.pending.clear();
  }

  state.loading = false;
  state.lastUpdate = Date.now();
  prune();
  persist();
  render();
  scheduleNext();

  liveFallback(initial);
}
/* Hazır dosyada telif nedeniyle özet yok. Her güncellemede (30 dakikada bir) açık konunun kaynakları tarayıcıdan da çekilir:
   özetler buradan gelir, GitHub'ın görevi gecikirse yeni haberler de. Arka planda yapılır, liste beklemeden gösterilir. */
async function liveFallback(direct) {
  if (IS_HOSTED && !state.live && state.cat !== 'acad') {
    state.live = true;
    (state.liveAt = state.liveAt || {})[state.cat] = Date.now();
    updateStatus();
    const live = SOURCES.filter(s => s.cat === state.cat && !state.hidden.has(s.id));
    try { await runPool(live, CONCURRENCY, src => loadSource(src, direct || atTop())); }
    finally {
      state.live = false;
      prune();
      persist();
      render();
    }
  }
}
const atTop = () => window.scrollY < 300;

function prune() {
  const now = Date.now();
  const byCat = {};
  for (const i of state.shown.values()) {
    const src = srcById[i.src];
    if (!src || now - i.date > maxAge(i.src)) continue;
    if (src.cat === 'acad' && !state.acadOn.has(src.id)) continue;   // takipten çıkarılan alt başlıklar
    (byCat[src.cat] = byCat[src.cat] || []).push(i);
  }
  const cap = cat => cat === 'acad' ? Math.max(MAX_ITEMS, 60 * state.acadOn.size) : MAX_ITEMS;
  state.floor = {};
  const arr = Object.entries(byCat).flatMap(([cat, l]) => {
    l.sort((a, b) => b.date - a.date);
    if (l.length >= cap(cat)) state.floor[cat] = l[cap(cat) - 1].date;
    return l.slice(0, cap(cat));
  });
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
function scheduleNext() {
  clearTimeout(timer);
  state.nextUpdate = Date.now() + state.interval * 60000;
  timer = setTimeout(() => { if (!document.hidden) refresh(atTop()); }, state.interval * 60000);
  updateStatus();
}

/* Telefonda uygulama arka plandayken zamanlayıcı durur. Geri dönüldüğünde güncelleme vakti geçmişse hemen güncellenir
   ve yeni haberler "N yeni haber" düğmesi beklenmeden listenin başına eklenir. */
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || state.loading || !state.lastUpdate || Date.now() < state.nextUpdate) return;
  await refresh(true);
  window.scrollTo({ top: 0, behavior: 'smooth' });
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
  if (item.src === 'search') {
    if (state.acadType !== 'all' && (item.vtype || '') !== state.acadType) return false;
    const v = state.venues[item.venueId];
    if (state.acadLevel === 'high' && !(v ? v.m >= HIGH_IMPACT : item.core)) return false;
    if (state.lang !== 'all' && item.lang !== state.lang) return false;
    return !(state.unreadOnly && state.read.has(item.id));
  }
  const src = srcById[item.src];
  if (!src || src.cat !== state.cat) return false;
  if (src.cat === 'acad' ? !state.acadOn.has(src.id) : state.hidden.has(src.id)) return false;
  if (src.cat === 'acad' && src.field !== state.field) return false;
  if (src.cat === 'acad') {
    if (PERIOD_DAYS[state.acadPeriod] && Date.now() - item.date > PERIOD_DAYS[state.acadPeriod] * 864e5) return false;
    if (state.acadType !== 'all' && (item.vtype || '') !== state.acadType) return false;
    if (state.acadLevel === 'high' && !((state.venues[item.venueId] || {}).m >= HIGH_IMPACT)) return false;
  }
  if (state.lang !== 'all' && (item.lang || src.lang) !== state.lang) return false;
  if (state.unreadOnly && state.read.has(item.id)) return false;
  const q = document.getElementById('search').value.trim().toLocaleLowerCase('tr');
  if (q && !(item.title + ' ' + item.summary).toLocaleLowerCase('tr').includes(q)) return false;
  return true;
}

function render() {
  const list = document.getElementById('list');
  const searching = state.cat === 'acad' && state.search;
  const mode = state.cat !== 'acad' ? 'date'
             : state.acadSort === 'relevance' && !searching ? 'score' : state.acadSort;
  const byScore = mode !== 'date';
  const order = { score: (a, b) => score(b) - score(a), date: (a, b) => b.date - a.date,
                  cites: (a, b) => (b.cites || 0) - (a.cites || 0), relevance: (a, b) => a.rank - b.rank }[mode];
  const items = (searching ? state.search.items : [...state.shown.values()]).filter(visible).sort(order);
  list.replaceChildren();

  if (searching) {
    const info = document.createElement('div');
    info.className = 'search-info';
    const t = document.createElement('span');
    const s = state.search;
    t.textContent = s.loading ? '“' + s.q + '” OpenAlex\'te aranıyor…'
      : s.err ? s.err
      : s.pick ? (s.authors.length ? '“' + s.q + '” adlı yazarlar: doğru kişiyi seç.' : '“' + s.q + '” adında yazar bulunamadı.')
      : s.author ? s.author.name + ' adlı yazarın seçili süzgeçlere uyan ' + (s.total || 0).toLocaleString('tr-TR') +
        ' yayını bulundu; ' + s.items.length + ' tanesi yüklendi.'
      : '“' + s.q + '” için seçili süzgeçlerle OpenAlex\'te ' + (s.total || 0).toLocaleString('tr-TR') +
        ' sonuç bulundu; ' + s.items.length + ' tanesi yüklendi.';
    const close = document.createElement('button');
    close.textContent = 'Aramayı kapat';
    close.addEventListener('click', closeSearch);
    info.append(t, close);
    list.append(info);
    if (s.pick && !s.loading) {
      for (const a of s.authors) {
        const b = document.createElement('button');
        b.className = 'author-pick';
        const n = document.createElement('strong');
        n.textContent = a.name;
        const m = document.createElement('span');
        m.textContent = [a.inst, a.works.toLocaleString('tr-TR') + ' yayın', a.cites.toLocaleString('tr-TR') + ' atıf'].filter(Boolean).join(' · ');
        b.append(n, m);
        b.addEventListener('click', () => runSearch(s.q, false, { id: a.id, name: a.name }));
        list.append(b);
      }
    }
  }

  if (!items.length && !(searching && (state.search.loading || state.search.err || state.search.pick))) {
    const e = document.createElement('div');
    e.className = 'empty';
    const noAcad = !searching && state.cat === 'acad' &&
      !SOURCES.some(s => s.cat === 'acad' && s.field === state.field && state.acadOn.has(s.id));
    if (noAcad && !srcOpen) { srcOpen = true; save('srcOpen', true); applySrcToggle(true); }
    if (noAcad && document.body.classList.contains('compact')) setCompact(false);
    e.textContent = noAcad
      ? 'Bu alanda takip ettiğin alt başlık yok. Yukarıdaki alt başlıklardan takip etmek istediklerine tıkla; seçtiğin başlıkların makaleleri hemen yüklenir.'
      : searching ? 'Seçili süzgeçlere uyan sonuç yok.'
      : state.loading ? 'Haberler getiriliyor…' : 'Gösterilecek haber yok.';
    list.append(e);
  }

  let lastDay = '';
  for (const it of items) {
    const label = byScore ? '' : dayLabel(it.date);
    if (label !== lastDay) {
      const h = document.createElement('div');
      h.className = 'day';
      h.textContent = label;
      list.append(h);
      lastDay = label;
    }
    const src = it.src === 'search' ? SEARCH_SRC : srcById[it.src];
    const translated = trNeeded(src);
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
    if (translated && /^https?:/.test(it.link)) {
      const o = document.createElement('a');
      o.className = 'orig';
      o.href = it.link; o.target = '_blank'; o.rel = 'noopener noreferrer';
      o.textContent = 'orijinal';
      o.addEventListener('click', () => { state.read.add(it.id); card.classList.add('read'); persist(); });
      meta.append(o);
    }
    if (src.cat === 'acad') {
      const extra = [];
      if (it.vtype === 'conference') extra.push('Konferans');
      if (it.cites) extra.push(it.cites + ' atıf');
      if (extra.length) { const x = document.createElement('span'); x.textContent = ' · ' + extra.join(' · '); meta.append(x); }
    }

    const a = document.createElement('a');
    a.className = 'title';
    a.href = trLink(src, it.link);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = translated ? trText(it.title) : it.title;
    if (translated && a.textContent !== it.title) a.title = it.title;
    a.addEventListener('click', () => {
      state.read.add(it.id);
      card.classList.add('read');
      persist();
    });

    card.append(meta, a);
    if (it.summary) {
      const p = document.createElement('div');
      p.className = 'sum';
      p.textContent = translated ? trText(it.summary) : it.summary;
      card.append(p);
    }
    list.append(card);
  }

  if (searching && !state.search.loading && state.search.items.length && state.search.items.length < state.search.total) {
    const more = document.createElement('button');
    more.className = 'more-results';
    more.textContent = 'Daha fazla sonuç yükle';
    more.addEventListener('click', () => runSearch(state.search.q, true, state.search.author));
    list.append(more);
  }

  const bar = document.getElementById('newBar');
  const n = [...state.pending.values()].filter(visible).length;
  bar.style.display = n ? 'block' : 'none';
  bar.textContent = n + ' yeni haber · göster';
  updateStatus();
  translateVisible(items);
}

/* Yalnızca seçilen kaynak açık kalır; zaten tek açık kaynak oysa bütün kaynaklar yeniden açılır */
let chipClickTimer = null, chipClickSrc = null, pressTimer = null, longPressed = false, lastPointer = '';
function solo(src) {
  const same = SOURCES.filter(s => s.cat === src.cat);
  const alone = !state.hidden.has(src.id) && same.every(s => s.id === src.id || state.hidden.has(s.id));
  for (const s of same) {
    if (alone || s.id === src.id) state.hidden.delete(s.id);
    else state.hidden.add(s.id);
  }
  save('hidden', [...state.hidden]);
  renderChips();
  render();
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
    if (!acad) b.title += ' · çift tıkla ya da basılı tut: yalnızca bu kaynak';
    const toggle = () => {
      if (acad) {
        if (state.acadOn.has(src.id)) state.acadOn.delete(src.id);
        else { state.acadOn.add(src.id); loadAcad([src], true, false).then(() => { prune(); persist(); }); }
        save('acadOn', [...state.acadOn]);
      } else {
        state.hidden.has(src.id) ? state.hidden.delete(src.id) : state.hidden.add(src.id);
        save('hidden', [...state.hidden]);
      }
      renderChips();
      render();
    };
    if (acad) b.addEventListener('click', toggle);
    else {
      // Tek tıklama gizler/gösterir; çift tıklama ya da basılı tutma yalnızca bu kaynağı açık bırakır
      b.addEventListener('click', () => {
        if (longPressed) { longPressed = false; return; }
        if (chipClickTimer && chipClickSrc === src.id) { clearTimeout(chipClickTimer); chipClickTimer = null; solo(src); return; }
        clearTimeout(chipClickTimer);
        chipClickSrc = src.id;
        chipClickTimer = setTimeout(() => { chipClickTimer = null; toggle(); }, 280);
      });
      // Basılı tutma: zamanlayıcı ya da telefonun kendi uzun basma olayı (contextmenu), hangisi önce gelirse bir kez çalışır
      const press = () => { if (longPressed) return; longPressed = true; solo(src); if (navigator.vibrate) navigator.vibrate(20); };
      b.addEventListener('pointerdown', e => {
        lastPointer = e.pointerType;
        longPressed = false;
        if (e.pointerType === 'mouse') return;
        clearTimeout(pressTimer);
        pressTimer = setTimeout(press, 500);
      });
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, () => clearTimeout(pressTimer));
      b.addEventListener('contextmenu', e => {
        e.preventDefault();
        if (lastPointer !== 'mouse') { clearTimeout(pressTimer); press(); }
      });
    }
    box.append(b);
  }
}

function updateStatus() {
  const el = document.getElementById('status');
  if (state.loading || (state.live && state.cat !== 'acad')) { el.textContent = 'Güncelleniyor…'; return; }
  if (!state.lastUpdate) { el.textContent = ''; return; }
  const when = t => new Date(t).toLocaleString('tr-TR', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  el.textContent = state.cat === 'acad'
    ? (state.acadTime ? 'Akademi verisi ' + when(state.acadTime) : 'Akademi verisi bekleniyor')
    : 'Son güncelleme ' + hhmm(state.lastUpdate);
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
  if (state.cat === 'acad' && state.search && !state.search.loading && !state.search.pick) runSearch(state.search.q);
  else render();
}

/* Her sekmenin arama metni ayrı tutulur; sekme değişince kutu o sekmenin metnini gösterir */
const searchTexts = {};
function setCat(c) {
  searchTexts[state.cat] = searchBox.value;
  searchBox.value = searchTexts[c] || '';
  state.cat = c;
  save('cat', c);
  document.querySelectorAll('#cats button').forEach(b => b.classList.toggle('on', b.dataset.cat === c));
  document.getElementById('fieldRow').style.display = c === 'acad' ? '' : 'none';
  document.getElementById('acadFilters').style.display = c === 'acad' ? '' : 'none';
  document.getElementById('oaSearch').style.display = c === 'acad' ? '' : 'none';
  oaMode.style.display = c === 'acad' ? '' : 'none';
  setPlaceholder();
  applySrcToggle(srcOpen);
  renderChips();
  render();
  // Bu konunun özetleri son güncellemeden beri çekilmediyse (başka sekmedeyken) şimdi çekilir
  if (c !== 'acad' && !state.loading && state.lastUpdate && ((state.liveAt || {})[c] || 0) < state.lastUpdate) liveFallback(atTop());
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
const searchBox = document.getElementById('search');
const oaMode = document.getElementById('oaMode');
function setPlaceholder() {
  searchBox.placeholder = state.cat !== 'acad' ? 'Haberlerde ara…' : oaMode.value === 'author' ? 'Yazar adı (Enter)…' : 'Konu ara (Enter)…';
}
oaMode.addEventListener('change', setPlaceholder);
searchBox.addEventListener('input', () => { if (!(state.cat === 'acad' && state.search)) render(); });
searchBox.addEventListener('keydown', e => { if (e.key === 'Enter' && state.cat === 'acad') runSearch(searchBox.value); });
document.getElementById('oaSearch').addEventListener('click', () => runSearch(searchBox.value));
document.getElementById('newBar').addEventListener('click', showPending);
/* Yenile düğmesi: gelen yeni haberler bekletilmeden listeye eklenir ve sayfa başına dönülür
   (otomatik yenilemede ise okuma bölünmesin diye "N yeni haber" düğmesiyle gösterilir) */
document.getElementById('refreshBtn').addEventListener('click', async () => {
  if (state.loading) return;
  await refresh(true, true);
  if (state.pending.size) showPending();
  else window.scrollTo({ top: 0, behavior: 'smooth' });
});

/* Çeviri seçenekleri: varsayılan İngilizce → Türkçe */
for (const [id, key, langs] of [['trFrom', 'from', TR_LANGS], ['trTo', 'to', TR_LANGS.filter(l => l[0] !== 'auto')]]) {
  const el = document.getElementById(id);
  for (const [v, n] of langs) { const o = document.createElement('option'); o.value = v; o.textContent = n; el.append(o); }
  el.value = tr[key];
  el.addEventListener('change', () => { tr[key] = el.value; save(id, el.value); tr.failed.clear(); render(); });
}
const trOn = document.getElementById('trOn');
trOn.checked = tr.on;
trOn.addEventListener('change', () => { tr.on = trOn.checked; save('trOn', tr.on); tr.failed.clear(); render(); });

const unread = document.getElementById('unreadOnly');
unread.checked = state.unreadOnly;
unread.addEventListener('change', () => { state.unreadOnly = unread.checked; save('unreadOnly', unread.checked); render(); });

for (const [id, key] of [['acadSort', 'acadSort'], ['acadType', 'acadType'], ['acadLevel', 'acadLevel'], ['acadPeriod', 'acadPeriod']]) {
  const el = document.getElementById(id);
  el.value = state[key];
  el.addEventListener('change', () => {
    state[key] = el.value;
    save(key, el.value);
    const s = state.cat === 'acad' && state.search;
    // Önem ve ilgililik sıralaması gelen sonuçlar üzerinde yapılır; yeni arama hakkı harcanmaz
    if (s && !s.loading && !s.pick && !(key === 'acadSort' && s.sort === serverSort())) runSearch(s.q);
    else render();
  });
}

const srcToggle = document.getElementById('srcToggle');
function applySrcToggle(open) {
  document.getElementById('chips').classList.toggle('closed', !open);
  const what = state.cat === 'acad' ? 'Alt başlıkları' : 'Kaynakları';
  srcToggle.textContent = what + (open ? ' gizle' : ' göster');
  srcToggle.classList.toggle('on', open);
}
let srcOpen = load('srcOpen', false);
applySrcToggle(srcOpen);
srcToggle.addEventListener('click', () => {
  srcOpen = !srcOpen;
  save('srcOpen', srcOpen);
  applySrcToggle(srcOpen);
});

/* Telefonda yer açmak için: sadece konu sekmeleri kalır, diğer satırlar gizlenir */
const aboutToggle = document.getElementById('aboutToggle');
aboutToggle.addEventListener('click', () => {
  const box = document.getElementById('about');
  box.hidden = !box.hidden;
  aboutToggle.classList.toggle('on', !box.hidden);
});

const moreToggle = document.getElementById('moreToggle');
function setCompact(on) {
  document.body.classList.toggle('compact', on);
  moreToggle.classList.toggle('on', !on);
  save('compact', on);
}
setCompact(load('compact', window.innerWidth < 700 || window.innerHeight < 520));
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
