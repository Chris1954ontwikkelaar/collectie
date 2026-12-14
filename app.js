'use strict';
/* Collectie – beheer van platen en cd's. Fase 1.
   Gegevens staan in IndexedDB op dit toestel; Discogs levert releasegegevens. */

const API = 'https://api.discogs.com';
const REFRESH_MS = 6 * 60 * 60 * 1000; // Discogs-voorwaarden: niet ouder dan 6 uur tonen
const CONDITIONS = ['', 'Mint (M)', 'Near Mint (NM)', 'Very Good Plus (VG+)', 'Very Good (VG)', 'Good Plus (G+)', 'Good (G)', 'Fair (F)', 'Poor (P)'];

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const cleanName = n => String(n ?? '').replace(/\s\(\d+\)$/, '');

// Eigen bevestigingsvenster in de stijl van de app (in plaats van de browsermelding
// "…github.io meldt het volgende"). Geeft true bij Verwijderen, false bij Annuleren.
function confirmBox(msg, okLabel = 'Verwijderen') {
  return new Promise(resolve => {
    const wrap = document.createElement('div');
    wrap.className = 'confirm-wrap';
    wrap.innerHTML = `<div class="confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-msg">
      <p id="confirm-msg">${esc(msg)}</p>
      <div class="confirm-btns"><button class="c-no">Annuleren</button><button class="c-yes danger">${esc(okLabel)}</button></div></div>`;
    const done = ok => { document.removeEventListener('keydown', onKey); wrap.remove(); resolve(ok); };
    const onKey = e => { if (e.key === 'Escape') done(false); };
    wrap.onclick = e => { if (e.target === wrap) done(false); };
    $('.c-no', wrap).onclick = () => done(false);
    $('.c-yes', wrap).onclick = () => done(true);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(wrap);
    $('.c-no', wrap).focus();
  });
}

/* ---------- Genres ---------- */
// Discogs gebruikt Engelse namen; in de app tonen we Nederlandse waar dat logisch is.
const GENRE_NL = {
  'Classical': 'Klassiek', 'Baroque': 'Barok', 'Romantic': 'Romantiek', 'Modern': 'Modern klassiek',
  'Contemporary': 'Hedendaags', 'Renaissance': 'Renaissance', 'Medieval': 'Middeleeuws', 'Opera': 'Opera',
  'Choral': 'Koormuziek', 'Early': 'Oude muziek', 'Impressionist': 'Impressionisme',
  'Folk, World, & Country': 'Folk, wereld & country', 'Stage & Screen': 'Film & musical', 'Soundtrack': 'Soundtrack',
  "Children's": 'Kinder', 'Non-Music': 'Geen muziek', 'Brass & Military': 'Blaas- & militaire muziek',
  'Electronic': 'Elektronisch', 'Easy Listening': 'Easy listening', 'Spoken Word': 'Gesproken woord',
};
const genreName = g => GENRE_NL[g] || g;
const splitGenres = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
// alles wat bij een item hoort: Discogs-genres, Discogs-stijlen en je eigen genres
function itemGenres(item) {
  const r = item.release || {};
  return { genres: r.genres || [], styles: r.styles || [], own: splitGenres(item.eigenGenre) };
}
function genreMatch(item, val) {
  const [kind, name] = [val.slice(0, 2), val.slice(2)];
  const g = itemGenres(item);
  if (kind === 'g:') return g.genres.includes(name);
  if (kind === 's:') return g.styles.includes(name);
  return g.own.some(x => norm(x) === norm(name));
}
// keuzelijst opbouwen uit wat er in je collectie zit, met aantallen
function fillGenreFilter() {
  const sel = $('#f-genre'); const cur = sel.value;
  const count = { g: new Map(), s: new Map(), e: new Map() };
  const add = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const it of items) {
    const g = itemGenres(it);
    new Set(g.genres).forEach(x => add(count.g, x));
    new Set(g.styles).forEach(x => add(count.s, x));
    const seen = new Set();
    g.own.forEach(x => { const k = x.toLowerCase(); if (!seen.has(k)) { seen.add(k); add(count.e, x); } });
  }
  const opts = (m, p) => [...m].sort((a, b) => genreName(a[0]).localeCompare(genreName(b[0]), 'nl'))
    .map(([k, n]) => `<option value="${esc(p + k)}">${esc(genreName(k))} (${n})</option>`).join('');
  const html = '<option value="">Alle genres</option>'
    + (count.g.size ? `<optgroup label="Genre">${opts(count.g, 'g:')}</optgroup>` : '')
    + (count.s.size ? `<optgroup label="Stijl">${opts(count.s, 's:')}</optgroup>` : '')
    + (count.e.size ? `<optgroup label="Eigen genre">${opts(count.e, 'e:')}</optgroup>` : '');
  if (html !== fillGenreFilter._last) { sel.innerHTML = html; fillGenreFilter._last = html; }
  sel.value = cur; if (sel.value !== cur) sel.value = '';
}

function toast(msg, ms = 2500) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

/* ---------- Opslag (IndexedDB) ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('collectie', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' });
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('items', mode); const s = t.objectStore('items');
      const out = fn(s); t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error);
    });
  },
  all() { return this.tx('readonly', s => s.getAll()); },
  put(item) { return this.tx('readwrite', s => s.put(item)); },
  del(id) { return this.tx('readwrite', s => s.delete(id)); },
};

let items = [];
async function load() { items = await DB.all(); renderList(); }

/* ---------- Instellingen ---------- */
const settings = {
  get token() { try { return localStorage.getItem('discogsToken') || ''; } catch { return ''; } },
  set token(v) { try { localStorage.setItem('discogsToken', v); } catch {} },
  get claudeKey() { try { return localStorage.getItem('claudeKey') || ''; } catch { return ''; } },
  set claudeKey(v) { try { localStorage.setItem('claudeKey', v); } catch {} },
  get ocrMode() { try { return localStorage.getItem('ocrMode') || 'auto'; } catch { return 'auto'; } },
  set ocrMode(v) { try { localStorage.setItem('ocrMode', v); } catch {} },
};
// Claude gebruiken als er een sleutel is en je niet voor 'altijd gratis' hebt gekozen
const useClaude = () => !!settings.claudeKey && settings.ocrMode !== 'gratis';

/* ---------- Discogs ---------- */
let lastCall = 0;
async function api(path) {
  const token = settings.token;
  if (!token) throw new Error('Geen Discogs-token. Vul die eerst in bij Instellingen.');
  const wait = lastCall + 1100 - Date.now(); // ruim binnen 60 verzoeken per minuut
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastCall = Date.now();
  const res = await fetch(API + path, { headers: { Authorization: 'Discogs token=' + token } });
  if (res.status === 401) throw new Error('Discogs weigert de token. Controleer hem bij Instellingen.');
  if (res.status === 429) throw new Error('Even te veel verzoeken bij Discogs. Probeer het over een minuut opnieuw.');
  if (!res.ok) throw new Error('Discogs gaf een fout (' + res.status + ').');
  return res.json();
}

function searchDiscogs({ barcode, catno, q, format }) {
  const p = new URLSearchParams({ type: 'release', per_page: '25' });
  if (barcode) p.set('barcode', barcode.replace(/\D/g, ''));
  if (catno) p.set('catno', catno.trim());
  if (q) p.set('q', q.trim());
  if (format) p.set('format', format);
  return api('/database/search?' + p);
}

function trimRelease(r) {
  const people = a => (a || []).map(x => ({ id: x.id, name: cleanName(x.anv || x.name), role: x.role || '', tracks: x.tracks || '', join: x.join || '' }));
  return {
    id: r.id, title: r.title, uri: r.uri, masterId: r.master_id || null,
    artists: people(r.artists), year: r.year || null, released: r.released || '', country: r.country || '',
    labels: (r.labels || []).map(l => ({ name: cleanName(l.name), catno: l.catno })),
    formats: (r.formats || []).map(f => ({ name: f.name, qty: f.qty, descriptions: f.descriptions || [], text: f.text || '' })),
    genres: r.genres || [], styles: r.styles || [],
    tracklist: (r.tracklist || []).filter(t => t.type_ !== 'heading' || t.title).map(t => ({
      position: t.position, title: t.title, duration: t.duration, heading: t.type_ === 'heading',
      artists: people(t.artists), credits: people(t.extraartists),
    })),
    credits: people(r.extraartists),
    images: (r.images || []).map(i => ({ type: i.type, uri: i.uri, uri150: i.uri150 })),
    barcodes: (r.identifiers || []).filter(i => i.type === 'Barcode').map(i => i.value),
    notes: r.notes || '',
  };
}

/* ---------- Hoestekst lezen met Claude ---------- */
// Vang veelgemaakte plakfouten op voordat we de sleutel bij Claude proberen.
function checkClaudeKey(key) {
  if (/…|\.\.\.|\*{3}/.test(key)) return 'Dit is een ingekorte sleutel, zoals hij in de lijst op platform.claude.com staat. De volledige sleutel zie je alleen direct na het aanmaken. Maak een nieuwe sleutel aan en kopieer hem meteen.';
  if (/^sk-ant-(usr|oat|ort|sid)/.test(key)) return 'Dit is een inlogcode, geen API-sleutel. Maak op platform.claude.com bij API keys een sleutel aan; die begint met sk-ant-api.';
  if (/^sk-ant-admin/.test(key)) return 'Dit is een beheerderssleutel. Voor de app heb je een gewone API-sleutel nodig; die begint met sk-ant-api.';
  if (!/^sk-ant-api/.test(key)) return 'Dit lijkt geen API-sleutel. Een sleutel begint met sk-ant-api en is ruim 100 tekens lang. Heb je misschien de naam van de sleutel geplakt in plaats van de sleutel zelf?';
  if (key.length < 90) return 'Deze sleutel lijkt onvolledig (' + key.length + ' tekens, normaal ruim 100). Kopieer hem opnieuw in zijn geheel.';
  return '';
}
// De Anthropic-SDK wordt pas geladen als je een foto laat lezen.
const SDK_URL = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.7.0/+esm';
let claudeClient = null;
async function claude() {
  const key = settings.claudeKey;
  if (!key) throw new Error('Geen Claude-sleutel. Vul die eerst in bij Instellingen.');
  if (!claudeClient || claudeClient._key !== key) {
    let Anthropic;
    try { ({ default: Anthropic } = await import(SDK_URL)); }
    catch { throw new Error('Kon de Claude-koppeling niet laden. Controleer je internetverbinding.'); }
    // De sleutel staat alleen op dit toestel, net als de Discogs-token.
    claudeClient = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
    claudeClient._key = key;
  }
  return claudeClient;
}

// Verklein een foto (bestand of camerabeeld) tot max. `max` px aan de lange kant.
// 1568 px is scherp genoeg voor kleine letters, en goedkoper.
async function photoToCanvas(file, max = 1568) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  if (bmp.close) bmp.close();
  return c;
}
async function photoToJpeg(file) {
  return (await photoToCanvas(file)).toDataURL('image/jpeg', 0.88).split(',')[1];
}

const OCR_PROMPT = `Dit is een foto van de achterkant van een platenhoes, een cd-hoesje of een bladzijde uit een cd-boekje.
Schrijf alle leesbare tekst over, precies zoals hij er staat en in de oorspronkelijke taal. Vertaal niets en vat niets samen.
Houd alinea's aan. Lees kolommen van links naar rechts, kolom voor kolom, en zet een witregel tussen kolommen.
Tracklists en credits zet je regel voor regel. Een woord dat je niet zeker kunt lezen zet je tussen [vierkante haken].
Geef alleen de overgeschreven tekst, zonder inleiding of uitleg. Staat er geen leesbare tekst op de foto, antwoord dan alleen: GEEN TEKST`;

const LABEL_PROMPT = `Dit is een foto van een plaat of cd: de rug, de achterkant, het label op de plaat of het schijfje.
Zoek de gegevens waarmee je deze uitgave op Discogs kunt vinden:
- catno: het catalogusnummer, precies zoals het er staat, met letters, spaties en streepjes (bijv. "CBS 32112", "BLP 4003", "7599-25959-2"). Geen matrixnummer uit de uitloopgroef en geen prijscode.
- label: de naam van het platenlabel
- artist: de artiest
- title: de titel van het album
- barcode: alleen de cijfers onder een streepjescode, als die leesbaar is
Antwoord alleen met één regel JSON, zonder uitleg, bijvoorbeeld:
{"catno":"CBS 32112","label":"CBS","artist":"Miles Davis","title":"Kind Of Blue","barcode":""}
Laat een veld leeg ("") als je het niet zeker kunt lezen.`;

// Stuur een foto met een opdracht naar Claude en geef de tekst van het antwoord terug.
async function askClaudeAboutPhoto(file, prompt, maxTokens) {
  const client = await claude();
  const data = await photoToJpeg(file);
  let msg;
  try {
    msg = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: maxTokens,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
        { type: 'text', text: prompt },
      ] }],
    });
  } catch (e) {
    const st = e && e.status;
    if (st === 401) throw new Error('Claude weigert de sleutel. Controleer hem bij Instellingen.');
    if (st === 429) throw new Error('Even te veel verzoeken bij Claude. Probeer het over een minuut opnieuw.');
    if (st === 400 && /credit/i.test(e.message || '')) throw new Error('Je Claude-tegoed is op. Vul het aan op platform.claude.com.');
    if (!navigator.onLine) throw new Error('Geen internet. Een foto kan alleen online gelezen worden.');
    throw new Error('Claude gaf een fout' + (st ? ' (' + st + ')' : '') + '.');
  }
  if (msg.stop_reason === 'refusal') throw new Error('Claude kon deze foto niet verwerken.');
  return { text: msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim(), cut: msg.stop_reason === 'max_tokens' };
}

/* ---------- Gratis tekstherkenning op het toestel (Tesseract) ---------- */
// Wordt pas geladen als je hem gebruikt. De eerste keer downloadt hij een taalbestand (een paar MB),
// daarna staat dat op het toestel en werkt het ook zonder internet.
const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.esm.min.js';
const tessWorkers = {};
let tessProgress = null; // functie die de voortgang toont
async function localOcr(file, langs) {
  if (!tessWorkers[langs]) tessWorkers[langs] = (async () => {
    let T;
    try { T = (await import(TESS_URL)).default; }
    catch { throw new Error('De gratis tekstherkenning kon niet laden. De eerste keer is internet nodig.'); }
    return T.createWorker(langs, 1, { logger: m => tessProgress && tessProgress(m) });
  })().catch(e => { delete tessWorkers[langs]; throw e; });
  const w = await tessWorkers[langs];
  const { data } = await w.recognize(await photoToCanvas(file, 2000));
  return String(data.text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function ocrProgressTo(el, label) {
  tessProgress = m => {
    const pct = m.progress ? ' ' + Math.round(m.progress * 100) + '%' : '';
    if (/load|initializ/i.test(m.status)) el.textContent = 'Tekstherkenning voorbereiden (de eerste keer even downloaden)…' + pct;
    else if (/recogniz/i.test(m.status)) el.textContent = label + pct;
  };
}

// Zoek in herkende tekst naar iets dat op een catalogusnummer lijkt, zoals 'CBS 32112' of '7599-25959-2'.
function findCatnos(text) {
  const out = [];
  const re = /\b([A-Z]{1,6}[ .\-]?\d{1,7}(?:[ .\-\/]\d{1,6}){0,3}(?:[ .\-]?[A-Z]{1,2}\b)?|\d{1,4}[ .\-]\d{3,6}(?:[ .\-]\d{1,3})?)\b/g;
  const bc = findBarcode(text);
  const skip = /^(STEREO|MONO|SIDE|KANT|SEITE|FACE|LP|CD|TRACK|NO|NR|VOL|PART)\b|^(19|20)\d\d$/;
  for (const line of String(text).toUpperCase().split('\n')) {
    let m;
    while ((m = re.exec(line))) {
      const c = m[1].replace(/\s+/g, ' ').trim();
      const digits = c.replace(/\D/g, '');
      if (c.length < 4 || c.length > 20 || digits.length < 3 || skip.test(c) || out.includes(c)) continue;
      if (bc && bc.includes(digits)) continue; // stukje van de barcode
      out.push(c);
    }
  }
  return out.slice(0, 6);
}
function findBarcode(text) {
  const digits = String(text).replace(/(\d)[ \-]+(?=\d)/g, '$1').match(/\d{12,13}/g) || [];
  return digits.find(validEan) || '';
}

async function readCoverText(file) {
  if (!useClaude()) {
    const text = await localOcr(file, 'eng+nld');
    if (text.replace(/\W/g, '').length < 3) throw new Error('Geen leesbare tekst gevonden. Probeer een scherpere foto, recht van voren en goed belicht.');
    return text;
  }
  const { text, cut } = await askClaudeAboutPhoto(file, OCR_PROMPT, 16000);
  if (!text || text === 'GEEN TEKST') throw new Error('Geen leesbare tekst gevonden. Probeer een scherpere foto, recht van voren.');
  return text + (cut ? '\n[\u2026 tekst afgebroken]' : '');
}

async function readLabel(file) {
  const { text } = await askClaudeAboutPhoto(file, LABEL_PROMPT, 2000);
  const m = text.match(/\{[\s\S]*\}/);
  let d = {};
  try { d = m ? JSON.parse(m[0]) : {}; } catch { d = {}; }
  const f = k => String(d[k] || '').trim();
  const out = { catno: f('catno'), label: f('label'), artist: f('artist'), title: f('title'), barcode: f('barcode').replace(/\D/g, '') };
  if (!out.catno && !out.barcode && !out.artist && !out.title) throw new Error('Geen catalogusnummer gevonden. Probeer een scherpere foto, dichterbij en recht van voren.');
  return out;
}

/* ---------- Zoeken in de collectie ---------- */
function artistLine(rel) {
  return (rel.artists || []).map((a, i, arr) => a.name + (i < arr.length - 1 ? (a.join ? ' ' + a.join + ' ' : ', ') : '')).join('').replace(/\s+,/g, ',');
}
function isVinyl(rel) { return (rel.formats || []).some(f => /vinyl|acetate|lathe/i.test(f.name)); }
function isCD(rel) { return (rel.formats || []).some(f => /^cd/i.test(f.name)); }

function indexOf(item) {
  if (item._idx) return item._idx;
  const r = item.release;
  const credits = [...(r.credits || []), ...(r.tracklist || []).flatMap(t => [...t.credits, ...t.artists])];
  item._idx = {
    artist: norm(artistLine(r)),
    title: norm(r.title),
    tracks: norm((r.tracklist || []).map(t => t.title).join(' | ')),
    credits: norm(credits.map(c => c.name + ' ' + c.role).join(' | ')),
    hoestekst: norm(item.hoestekst || ''),
    other: norm([r.year, r.released, r.country, ...(r.labels || []).flatMap(l => [l.name, l.catno]), ...r.genres, ...r.styles,
      ...[...r.genres, ...r.styles].map(genreName), item.eigenGenre,
      ...(r.formats || []).flatMap(f => [f.name, ...f.descriptions, f.text]), ...(r.barcodes || []), item.locatie, item.staat, item.notities].join(' ')),
  };
  return item._idx;
}

function matchItem(item, terms) {
  const ix = indexOf(item); let where = '';
  for (const t of terms) {
    if (ix.artist.includes(t) || ix.title.includes(t) || ix.other.includes(t)) continue;
    if (ix.tracks.includes(t)) { where ||= 'nummer'; continue; }
    if (ix.credits.includes(t)) { where ||= 'muzikant'; continue; }
    if (ix.hoestekst.includes(t)) { where ||= 'hoestekst'; continue; }
    return null;
  }
  return { where };
}

function hitDetail(item, q) {
  // laat zien waarom een plaat matcht op een nummer of muzikant
  const t = norm(q); const r = item.release;
  const tr = (r.tracklist || []).find(x => norm(x.title).includes(t));
  if (tr) return 'Nummer: ' + tr.title;
  const all = [...(r.credits || []), ...(r.tracklist || []).flatMap(x => x.credits)];
  const c = all.find(x => norm(x.name).includes(t));
  if (c) return 'Met: ' + c.name + (c.role ? ' (' + c.role + ')' : '');
  const h = item.hoestekst || ''; const i = norm(h).indexOf(t);
  if (i >= 0) return 'Hoestekst: …' + h.slice(Math.max(0, i - 30), i + t.length + 40).replace(/\s+/g, ' ') + '…';
  return '';
}

/* ---------- Weergave: lijst ---------- */
function thumbOf(rel) {
  const img = (rel.images || []).find(i => i.type === 'primary') || (rel.images || [])[0];
  return img ? img.uri150 : '';
}
// lijstplaatje: Discogs-hoes, of anders je eigen eerste foto
function thumbFor(item) { return thumbOf(item.release) || (item.fotos || [])[0] || ''; }
function formatLine(rel) {
  return (rel.formats || []).map(f => (f.qty > 1 ? f.qty + '× ' : '') + f.name + (f.descriptions.length ? ', ' + f.descriptions.join(', ') : '')).join(' + ');
}

function renderList() {
  const q = $('#q').value.trim();
  const terms = norm(q).split(/\s+/).filter(Boolean);
  fillGenreFilter();
  const fmt = $('#f-format').value; const sort = $('#f-sort').value; const gen = $('#f-genre').value;
  let rows = items.map(it => ({ it, m: terms.length ? matchItem(it, terms) : { where: '' } })).filter(x => x.m);
  if (fmt === 'vinyl') rows = rows.filter(x => isVinyl(x.it.release));
  if (fmt === 'cd') rows = rows.filter(x => isCD(x.it.release));
  if (gen) rows = rows.filter(x => genreMatch(x.it, gen));
  const key = {
    artist: x => norm(artistLine(x.it.release)).replace(/^the /, '') + ' ' + (x.it.release.year || 0),
    title: x => norm(x.it.release.title),
    year: x => String(x.it.release.year || 9999).padStart(4, '0'),
    added: x => String(9e15 - (x.it.added || 0)),
  }[sort];
  rows.sort((a, b) => key(a).localeCompare(key(b)));

  $('#count').textContent = items.length ? (terms.length || fmt || gen ? rows.length + ' van ' : '') + items.length + (items.length === 1 ? ' item' : ' items') : '';
  $('#empty').classList.toggle('hidden', items.length > 0);
  $('#list').innerHTML = rows.slice(0, 500).map(({ it, m }) => {
    const r = it.release; const th = thumbFor(it);
    const extra = m.where ? hitDetail(it, q.split(/\s+/).find(t => !norm(artistLine(r)).includes(norm(t))) || q) : '';
    return `<li class="row" data-id="${esc(it.id)}">
      ${th ? `<img class="thumb" loading="lazy" src="${esc(th)}" alt="">` : '<div class="thumb"></div>'}
      <div class="meta"><div class="t">${esc(r.title)}</div><div class="a">${esc(artistLine(r))}</div>
      <div class="s">${esc([r.year, formatLine(r), it.locatie].filter(Boolean).join(' · '))}</div>
      ${extra ? `<div class="match">${esc(extra)}</div>` : ''}</div></li>`;
  }).join('');
}

/* ---------- Weergave: detail ---------- */
function reviewLinks(r) {
  const a = artistLine(r); const q = encodeURIComponent(a + ' ' + r.title);
  const links = [
    ['Wikipedia (beoordelingen van critici)', 'https://en.wikipedia.org/w/index.php?search=' + encodeURIComponent(a + ' ' + r.title + ' album')],
    ['AllMusic', 'https://www.allmusic.com/search/albums/' + q],
    ['Discogs-pagina (met reviews van gebruikers)', r.uri],
  ];
  if (r.barcodes && r.barcodes[0]) links.push(['MusicBrainz / CritiqueBrainz', 'https://musicbrainz.org/search?type=release&method=advanced&query=barcode%3A' + encodeURIComponent(r.barcodes[0].replace(/\D/g, ''))]);
  links.push(['Delpher (Nederlandse kranten)', `https://www.delpher.nl/nl/kranten/results?query=${q}&coll=ddd`]);
  return links.map(([t, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a>`).join('');
}

/* Klikbare naam: opent alle albums waaraan deze persoon meewerkte */
function nameLink(p) {
  if (!p || !p.name) return '';
  if (!p.id || p.id === 194) return esc(p.name); // 194 = 'Various' bij Discogs
  return `<button class="namelink" data-aid="${esc(p.id)}" data-name="${esc(p.name)}">${esc(p.name)}</button>`;
}
function artistLinks(rel) {
  return (rel.artists || []).map((a, i, arr) => nameLink(a) + (i < arr.length - 1 ? (a.join ? ' ' + esc(a.join) + ' ' : ', ') : '')).join('');
}

/* Zoekterm voor Spotify/Qobuz: alleen hoofdartiest + albumtitel, zonder Discogs-toevoegingen */
function listenQuery(r) {
  const a = (r.artists || [])[0];
  let artist = a && a.id !== 194 ? a.name : '';           // 'Various' weglaten
  artist = cleanName(artist.replace(/\*/g, '').trim()).replace(/^the\s+/i, '');
  let title = String(r.title || '')
    .replace(/\s*[\(\[][^\)\]]*(remaster|deluxe|edition|reissue|expanded|anniversary|mono|stereo|bonus|version)[^\)\]]*[\)\]]\s*$/i, '')
    .replace(/\*/g, '');
  return (artist + ' ' + title).replace(/["'’\/:]/g, ' ').replace(/\s+/g, ' ').trim();
}

function listenLinks(r) {
  const q = encodeURIComponent(listenQuery(r));
  return [
    ['Openen in Spotify', 'https://open.spotify.com/search/' + q + '/albums'],
    ['Zoeken op Qobuz', 'https://www.qobuz.com/nl-nl/search?q=' + q],
  ].map(([t, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a>`).join('');
}

function gallery(r) {
  // alle afbeeldingen van Discogs: voorkant, achterkant, boekje, labels
  const imgs = r.images || [];
  if (imgs.length < 2) return '';
  return `<div class="card"><h2>Hoes, achterkant en boekje</h2>
    <p class="hint">${imgs.length} afbeeldingen. Tik op een afbeelding om hem groot te openen, bijvoorbeeld om de hoestekst te lezen.</p>
    <div class="gallery">${imgs.map((i, n) => `<a href="${esc(i.uri)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(i.uri150 || i.uri)}" alt="Afbeelding ${n + 1}"></a>`).join('')}</div></div>`;
}

function creditList(list) {
  if (!list || !list.length) return '';
  // groepeer per persoon
  const by = new Map();
  for (const c of list) { const k = c.name; if (!by.has(k)) by.set(k, { p: c, roles: [] }); by.get(k).roles.push(c.role + (c.tracks ? ' [' + c.tracks + ']' : '')); }
  return '<ul class="credits">' + [...by.values()].map(({ p, roles }) => `<li>${nameLink(p)} <span class="role">– ${esc(roles.filter(Boolean).join(', '))}</span></li>`).join('') + '</ul>';
}

function renderDetail(item) {
  const r = item.release;
  const img = (r.images || []).find(i => i.type === 'primary') || (r.images || [])[0];
  const fotos = item.fotos || [];
  const cover = img ? img.uri : fotos[0];
  const v = $('#view-detail');
  v.innerHTML = `<div class="detail">
    <button class="backbtn" id="btn-back">← Terug</button>
    ${justAdded === item.id ? `<div class="added">Toegevoegd aan je collectie. <button class="primary" id="btn-next">Volgende scannen</button></div>` : ''}
    ${cover ? `<img class="cover" src="${esc(cover)}" alt="Hoes">` : ''}
    <h2>${esc(r.title)}</h2>
    <div class="artist">${artistLinks(r)}</div>
    <dl class="facts">
      ${r.released || r.year ? `<dt>Uitgegeven</dt><dd>${esc(r.released || r.year)}</dd>` : ''}
      ${r.country ? `<dt>Land</dt><dd>${esc(r.country)}</dd>` : ''}
      ${r.labels.length ? `<dt>Label</dt><dd>${esc(r.labels.map(l => l.name + ' – ' + l.catno).join('; '))}</dd>` : ''}
      <dt>Formaat</dt><dd>${esc(formatLine(r))}</dd>
      ${r.genres.length ? `<dt>Genre</dt><dd>${esc(r.genres.map(genreName).join(', '))}</dd>` : ''}
      ${r.styles.length ? `<dt>Stijl</dt><dd>${esc(r.styles.map(genreName).join(', '))}</dd>` : ''}
      ${r.barcodes.length ? `<dt>Barcode</dt><dd>${esc(r.barcodes[0])}</dd>` : ''}
    </dl>

    <div class="card">
      <h2>Mijn exemplaar</h2>
      <label>Staat<select id="d-staat">${CONDITIONS.map(c => `<option ${c === item.staat ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
      <label>Eigen genre<input id="d-genre" value="${esc(item.eigenGenre || '')}" placeholder="bijv. Barok, Kerst, Nederlandstalig"></label>
      <p class="hint">Vul aan wat Discogs niet heeft; scheid meerdere genres met een komma. Ze verschijnen in de genre-keuzelijst.</p>
      <label>Locatie in de kast<input id="d-locatie" value="${esc(item.locatie)}" placeholder="bijv. Kast 2, plank 3"></label>
      <label>Notities<textarea id="d-notities">${esc(item.notities)}</textarea></label>
      <div class="ownphotos">${fotos.map((f, i) => `<div class="ownphoto"><img src="${esc(f)}" data-i="${i}" alt="Eigen foto ${i + 1}"><button class="delphoto" data-i="${i}" aria-label="Foto verwijderen">×</button></div>`).join('')}</div>
      <label class="filebtn">${fotos.length ? 'Nog een eigen foto' : 'Eigen foto maken'}<input id="d-ownphoto" type="file" accept="image/*" capture="environment"></label>
      <p class="hint">Bijvoorbeeld van de hoes, het label of een handtekening. De foto blijft op dit toestel en gaat mee in de back-up.</p>
      <button class="primary" id="btn-save">Opslaan</button>
      <button id="btn-del">Verwijderen</button>
    </div>

    <div class="card"><h2>Nummers</h2><ul class="tracks">
      ${r.tracklist.map(t => t.heading ? `<li><b>${esc(t.title)}</b></li>` : `<li><span class="pos">${esc(t.position)}</span>${esc(t.title)}<span class="dur">${esc(t.duration)}</span>
        ${t.artists.length ? `<div class="tc">${t.artists.map(nameLink).join(', ')}</div>` : ''}
        ${t.credits.length ? `<div class="tc">${t.credits.map(c => nameLink(c) + (c.role ? ' (' + esc(c.role) + ')' : '')).join(', ')}</div>` : ''}</li>`).join('')}
    </ul></div>

    ${r.credits.length ? `<div class="card"><h2>Muzikanten en medewerkers</h2>${creditList(r.credits)}</div>` : ''}

    ${gallery(r)}

    <div class="card"><h2>Hoestekst</h2>
      <p class="hint">Fotografeer de achterkant of een bladzijde uit het boekje. De app zet de foto om in tekst, die je hier bewaart en kunt doorzoeken.</p>
      <label class="filebtn">Foto maken of kiezen<input id="d-photo" type="file" accept="image/*" capture="environment"></label>
      <p id="d-ocr-msg" class="hint"></p>
      <textarea id="d-hoestekst" class="hoestekst" placeholder="Nog geen hoestekst">${esc(item.hoestekst || '')}</textarea>
      <button id="btn-hoestekst">Tekst opslaan</button>
    </div>

    <div class="card"><h2>Luisteren</h2>
      <div class="links">${listenLinks(r)}</div></div>

    <div class="card"><h2>Recensies</h2>
      <p class="hint">Zoekt het album op bij bronnen met recensies. In een volgende versie verschijnt hier een gerangschikte lijst met scores.</p>
      <div class="links">${reviewLinks(r)}</div></div>

    ${r.notes ? `<div class="card"><h2>Notities bij de uitgave</h2><div class="notes">${esc(r.notes)}</div></div>` : ''}

    <p class="attrib"><a href="${esc(r.uri)}" target="_blank" rel="noopener">Data provided by Discogs.</a>
      Ververst: ${item.refreshed ? new Date(item.refreshed).toLocaleString('nl-NL') : 'onbekend'}</p>
  </div>`;

  $('#btn-back').onclick = () => show('view-list');
  currentItem = item;
  if ($('#btn-next')) $('#btn-next').onclick = () => { show('view-add'); startScan(); };
  $('#d-ownphoto').onchange = async e => {
    const file = e.target.files[0]; e.target.value = ''; if (!file) return;
    try {
      const url = (await photoToCanvas(file, 1200)).toDataURL('image/jpeg', 0.8);
      item.fotos = [...(item.fotos || []), url]; await DB.put(strip(item));
      toast('Foto bewaard'); renderList(); renderDetail(item);
    } catch { toast('Deze foto kon niet worden gelezen'); }
  };
  v.querySelector('.ownphotos').onclick = async e => {
    const del = e.target.closest('.delphoto');
    if (del) {
      if (!await confirmBox('Weet je zeker dat je deze foto wilt verwijderen?')) return;
      item.fotos = (item.fotos || []).filter((_, i) => i !== Number(del.dataset.i)); await DB.put(strip(item));
      renderList(); renderDetail(item); return;
    }
    const im = e.target.closest('img'); if (im) showBig(im.src);
  };
  $('#btn-save').onclick = async () => {
    item.staat = $('#d-staat').value; item.eigenGenre = splitGenres($('#d-genre').value).join(', '); item.locatie = $('#d-locatie').value.trim(); item.notities = $('#d-notities').value;
    delete item._idx; await DB.put(strip(item)); toast('Opgeslagen'); renderList();
  };
  $('#d-photo').onchange = async e => {
    const file = e.target.files[0]; e.target.value = ''; if (!file) return;
    const m = $('#d-ocr-msg');
    m.textContent = useClaude() ? 'Claude leest de tekst… (meestal binnen een halve minuut)' : 'Tekst lezen op dit toestel…';
    ocrProgressTo(m, 'Tekst lezen op dit toestel…');
    try {
      const text = await readCoverText(file);
      const prev = (item.hoestekst || '').trim();
      item.hoestekst = prev ? prev + '\n\n---\n\n' + text : text; // meerdere foto's: tekst wordt aangevuld
      delete item._idx; await DB.put(strip(item));
      $('#d-hoestekst').value = item.hoestekst; m.textContent = 'Tekst gelezen en opgeslagen. Controleer en verbeter waar nodig.';
    } catch (err) { m.textContent = err.message; }
  };
  $('#btn-hoestekst').onclick = async () => {
    item.hoestekst = $('#d-hoestekst').value; delete item._idx; await DB.put(strip(item)); toast('Hoestekst opgeslagen');
  };
  $('#btn-del').onclick = async () => {
    if (!await confirmBox('Weet je zeker dat je dit wilt verwijderen?')) return;
    await DB.del(item.id); items = items.filter(i => i.id !== item.id); renderList(); show('view-list'); toast('Verwijderd');
  };
}

/* ---------- Weergave: persoon (medewerker) ---------- */
let currentItem = null;
function inItem(item, aid) {
  const r = item.release;
  const all = [...(r.artists || []), ...(r.credits || []), ...(r.tracklist || []).flatMap(t => [...t.artists, ...t.credits])];
  const roles = [...new Set(all.filter(p => p.id === aid).map(p => p.role || 'Artiest'))];
  return all.some(p => p.id === aid) ? roles : null;
}

async function openPerson(aid, name) {
  const back = currentItem;
  const v = $('#view-detail');
  const own = items.map(it => ({ it, roles: inItem(it, aid) })).filter(x => x.roles)
    .sort((a, b) => (a.it.release.year || 9999) - (b.it.release.year || 9999));
  v.innerHTML = `<div class="detail">
    <button class="backbtn" id="btn-pback">← Terug</button>
    <h2>${esc(name)}</h2>
    <div class="card"><h2>In je collectie (${own.length})</h2>
      <ul class="list">${own.map(({ it, roles }) => { const r = it.release; const th = thumbFor(it);
        return `<li class="row" data-id="${esc(it.id)}">${th ? `<img class="thumb" loading="lazy" src="${esc(th)}" alt="">` : '<div class="thumb"></div>'}
        <div class="meta"><div class="t">${esc(r.title)}</div><div class="a">${esc(artistLine(r))}</div>
        <div class="s">${esc([r.year, roles.join(', ')].filter(Boolean).join(' · '))}</div></div></li>`; }).join('')}</ul></div>
    <div class="card"><h2>Op Discogs</h2><div id="p-disc"><p class="hint">Ophalen…</p></div>
      <p class="hint"><a href="https://www.discogs.com/artist/${esc(aid)}" target="_blank" rel="noopener">Volledige lijst op Discogs</a></p></div>
  </div>`;
  show('view-detail');
  $('#btn-pback').onclick = () => back ? (renderDetail(back), show('view-detail')) : show('view-list');
  v.querySelector('.list').onclick = e => { const li = e.target.closest('.row'); if (li) openDetail(li.dataset.id); };

  const box = $('#p-disc');
  if (!navigator.onLine) { box.innerHTML = '<p class="hint">Geen internet: alleen je eigen collectie is te zien.</p>'; return; }
  try {
    const data = await api('/artists/' + aid + '/releases?sort=year&sort_order=asc&per_page=100');
    const rel = data.releases || [];
    if (!rel.length) { box.innerHTML = '<p class="hint">Discogs heeft geen andere albums gevonden.</p>'; return; }
    const ownIds = new Set(items.map(i => i.releaseId));
    const ownMasters = new Set(items.map(i => i.release.masterId).filter(Boolean));
    const total = data.pagination && data.pagination.items;
    box.innerHTML = `<p class="hint">${total > rel.length ? 'De eerste ' + rel.length + ' van ' + total : rel.length} albums en uitgaven. Tik op een uitgave om hem aan je collectie toe te voegen.</p>` +
      rel.map(x => {
        const have = x.type === 'master' ? ownMasters.has(x.id) : ownIds.has(x.id);
        const body = `${x.thumb ? `<img class="thumb" loading="lazy" src="${esc(x.thumb)}" alt="">` : '<div class="thumb"></div>'}
          <div class="meta"><div class="t">${esc(x.title)}</div><div class="a">${esc(cleanName(x.artist))}</div>
          <div class="s">${esc([x.year, ({ Main: 'Hoofdartiest', Appearance: 'Gastoptreden', TrackAppearance: 'Op een of meer nummers', UnofficialRelease: 'Onofficiële uitgave' })[x.role] || x.role, x.format, x.label].filter(Boolean).join(' · '))}</div>
          ${have ? '<div class="match">Staat in je collectie</div>' : ''}</div>`;
        return x.type === 'master'
          ? `<a class="result" href="https://www.discogs.com/master/${esc(x.id)}" target="_blank" rel="noopener">${body}</a>`
          : `<div class="result" data-rid="${esc(x.id)}">${body}</div>`;
      }).join('');
    box.onclick = e => { const r = e.target.closest('.result[data-rid]'); if (r) { toast('Gegevens ophalen…'); addRelease(Number(r.dataset.rid)); } };
  } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; }
}

function showBig(src) {
  const o = document.createElement('div'); o.className = 'lightbox';
  o.innerHTML = `<img src="${esc(src)}" alt="">`; o.onclick = () => o.remove();
  document.body.appendChild(o);
}

const strip = it => { const { _idx, ...rest } = it; return rest; };

async function openDetail(id) {
  const item = items.find(i => i.id === id); if (!item) return;
  renderDetail(item); show('view-detail');
  // ververs als de gegevens ouder zijn dan 6 uur
  if (navigator.onLine && settings.token && Date.now() - (item.refreshed || 0) > REFRESH_MS) {
    try {
      item.release = trimRelease(await api('/releases/' + item.releaseId)); item.refreshed = Date.now(); delete item._idx;
      await DB.put(strip(item));
      if ($('#view-detail').classList.contains('active') && $('#btn-back')) renderDetail(item);
    } catch (e) { /* offline of fout: toon wat er is */ }
  }
}

/* ---------- Toevoegen ---------- */
let justAdded = null; // id van het zojuist toegevoegde exemplaar: toont de knop 'Volgende scannen'
async function runSearch(params) {
  const box = $('#results');
  box.innerHTML = '<p class="hint">Zoeken op Discogs…</p>';
  try {
    const data = await searchDiscogs(params);
    const res = data.results || [];
    if (!res.length) { box.innerHTML = '<p class="hint">Niets gevonden. Probeer het catalogusnummer of artiest en titel.</p>'; return 0; }
    box.innerHTML = `<p class="hint">${res.length} uitgave(n) gevonden. Kies de juiste persing:</p>` + res.map(x => `
      <div class="result" data-rid="${x.id}">
        ${x.thumb ? `<img class="thumb" loading="lazy" src="${esc(x.thumb)}" alt="">` : '<div class="thumb"></div>'}
        <div class="meta"><div class="t">${esc(x.title)}</div>
        <div class="s">${esc([x.year, x.country, (x.label || [])[0], x.catno, (x.format || []).join(', ')].filter(Boolean).join(' · '))}</div>
        ${items.some(i => i.releaseId === x.id) ? '<div class="match">Staat al in je collectie</div>' : ''}</div>
      </div>`).join('');
    return res.length;
  } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; return -1; }
}

async function addRelease(rid) {
  const box = $('#results');
  box.innerHTML = '<p class="hint">Gegevens ophalen…</p>';
  try {
    const rel = trimRelease(await api('/releases/' + rid));
    const item = { id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random(), releaseId: rel.id, release: rel,
      staat: '', locatie: '', notities: '', added: Date.now(), refreshed: Date.now() };
    await DB.put(item); items.push(item); renderList();
    box.innerHTML = ''; ['#in-barcode', '#in-catno', '#in-q'].forEach(s => $(s).value = '');
    toast('Toegevoegd: ' + rel.title);
    justAdded = item.id;
    openDetail(item.id);
  } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; }
}

/* ---------- Camera: barcode scannen en foto van het catalogusnummer ---------- */
// Chrome op Android heeft een ingebouwde barcodelezer. Ontbreekt die (bijv. op de laptop of zonder
// Google Play-services), dan laden we eenmalig een vervangende lezer (ZXing) van internet.
const BARCODE_FALLBACK_URL = 'https://cdn.jsdelivr.net/npm/barcode-detector@3.2.5/dist/es/ponyfill.js/+esm';
const BARCODE_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
let detectorP = null;
function getDetector() {
  if (!detectorP) detectorP = (async () => {
    if ('BarcodeDetector' in window) {
      try {
        const sup = await window.BarcodeDetector.getSupportedFormats();
        const f = BARCODE_FORMATS.filter(x => sup.includes(x));
        if (f.length) return new window.BarcodeDetector({ formats: f });
      } catch {}
    }
    const mod = await import(BARCODE_FALLBACK_URL);
    return new mod.BarcodeDetector({ formats: BARCODE_FORMATS });
  })().catch(e => { detectorP = null; throw e; });
  return detectorP;
}

// Klopt het controlecijfer van een EAN/UPC-code? Voorkomt verkeerd gelezen codes.
function validEan(code) {
  if (!/^\d{8}$|^\d{12,13}$/.test(code)) return false;
  const d = code.split('').map(Number); const check = d.pop();
  const sum = d.reverse().reduce((s, n, i) => s + n * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - sum % 10) % 10 === check;
}

function cameraError(e) {
  const n = e && e.name;
  if (!window.isSecureContext) return 'De camera werkt alleen als de app via https geopend is.';
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'De app mag de camera niet gebruiken. Tik in Chrome op het pictogram links van het adres, kies Machtigingen en zet Camera op Toestaan. Probeer het daarna opnieuw.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'Er is geen camera gevonden op dit toestel.';
  if (n === 'NotReadableError' || n === 'AbortError') return 'De camera is bezet door een andere app. Sluit die app en probeer het opnieuw.';
  return 'De camera kon niet starten (' + (n || 'onbekende fout') + ').';
}

let stream = null, scanning = false, torchOn = false;
function camTrack() { return stream && stream.getVideoTracks()[0]; }

async function startScan() {
  const msg = $('#scan-msg');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { msg.textContent = cameraError({}); return; }
  msg.textContent = 'Camera starten…';
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
  } catch (e) { stream = null; msg.textContent = cameraError(e); return; }

  const video = $('#video'); video.srcObject = stream;
  try { await video.play(); } catch {}
  $('#scanner').classList.remove('hidden');
  $('#btn-scan').classList.add('hidden'); $('#btn-stop').classList.remove('hidden'); $('#btn-shot').classList.remove('hidden');
  $('#lbl-catphoto').classList.add('hidden');

  // scherpstellen en lamp, als het toestel dat ondersteunt
  const track = camTrack(); torchOn = false;
  const caps = (track && track.getCapabilities) ? track.getCapabilities() : {};
  if (caps.focusMode && caps.focusMode.includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  $('#btn-torch').classList.toggle('hidden', !caps.torch);
  $('#btn-torch').classList.remove('on');

  let detector = null;
  try { detector = await getDetector(); }
  catch { msg.textContent = 'De barcodelezer kon niet laden (geen internet?). Je kunt wel een foto van het catalogusnummer maken, of de barcode hieronder intypen.'; return; }
  if (!stream) return; // intussen gestopt
  msg.textContent = 'Houd de barcode in het kader, op ongeveer 15 cm. Lukt het niet? Zet de lamp aan of houd de hoes iets schuiner tegen schittering.';
  scanning = true;
  const tick = async () => {
    if (!scanning) return;
    try {
      if (video.readyState >= 2) {
        const codes = await detector.detect(video);
        const hit = codes.map(c => String(c.rawValue).trim()).find(validEan);
        if (hit && scanning) {
          stopScan();
          if (navigator.vibrate) navigator.vibrate(80);
          $('#in-barcode').value = hit; msg.textContent = 'Barcode gelezen: ' + hit;
          runSearch({ barcode: hit }); return;
        }
      }
    } catch {}
    setTimeout(tick, 150);
  };
  tick();
}

function stopScan() {
  scanning = false;
  if (stream) stream.getTracks().forEach(t => t.stop()); stream = null;
  const v = $('#video'); if (v) v.srcObject = null;
  $('#scanner').classList.add('hidden'); $('#btn-scan').classList.remove('hidden');
  $('#btn-stop').classList.add('hidden'); $('#btn-shot').classList.add('hidden'); $('#btn-torch').classList.add('hidden');
  $('#lbl-catphoto').classList.remove('hidden');
}

async function toggleTorch() {
  const track = camTrack(); if (!track) return;
  try { await track.applyConstraints({ advanced: [{ torch: !torchOn }] }); torchOn = !torchOn; $('#btn-torch').classList.toggle('on', torchOn); }
  catch { toast('De lamp kan niet worden bediend op dit toestel'); }
}

// Maak een foto met de camera die al open staat: in volle resolutie als het kan, anders het huidige beeld.
async function grabPhoto() {
  const track = camTrack();
  if (track && 'ImageCapture' in window) {
    try { return await new ImageCapture(track).takePhoto(); } catch {}
  }
  const v = $('#video'); const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
  return new Promise(res => c.toBlob(res, 'image/jpeg', 0.92));
}

async function shootLabel() {
  const btn = $('#btn-shot'); btn.disabled = true;
  try {
    const photo = await grabPhoto();
    if (navigator.vibrate) navigator.vibrate(40);
    stopScan();
    await searchFromLabel(photo);
  } catch (e) { $('#scan-msg').textContent = e.message || 'De foto mislukte. Probeer het opnieuw.'; }
  finally { btn.disabled = false; }
}

async function searchFromLabel(file) {
  const msg = $('#scan-msg');
  $('#results').innerHTML = ''; $('#catno-chips').innerHTML = '';
  if (!useClaude()) return searchFromLabelLocal(file);
  msg.textContent = 'Claude leest het catalogusnummer… (meestal binnen tien seconden)';
  let d;
  try { d = await readLabel(file); } catch (e) { msg.textContent = e.message; return; }
  $('#in-catno').value = d.catno; $('#in-barcode').value = d.barcode;
  $('#in-q').value = [d.artist, d.title].filter(Boolean).join(' ');
  msg.textContent = 'Gelezen: ' + [d.catno && 'catalogusnummer ' + d.catno, d.label, d.artist, d.title, d.barcode && 'barcode ' + d.barcode].filter(Boolean).join(' · ') +
    '. Klopt iets niet? Verbeter het hieronder en tik op Zoeken op Discogs.';
  // eerst zo precies mogelijk zoeken, daarna ruimer
  const tries = [];
  if (d.barcode && validEan(d.barcode)) tries.push({ barcode: d.barcode });
  if (d.catno) tries.push({ catno: d.catno });
  if (d.catno && (d.artist || d.title)) tries.push({ q: [d.artist, d.catno].filter(Boolean).join(' ') });
  if (d.artist || d.title) tries.push({ q: [d.artist, d.title].filter(Boolean).join(' ') });
  for (const p of tries) { if (await runSearch(p) !== 0) return; } // stop bij resultaat of fout
}

// Gratis variant: tekst herkennen op het toestel en zelf het catalogusnummer zoeken.
async function searchFromLabelLocal(file) {
  const msg = $('#scan-msg'); msg.textContent = 'Tekst lezen op dit toestel…';
  ocrProgressTo(msg, 'Tekst lezen op dit toestel…');
  let text;
  try { text = await localOcr(file, 'eng'); } catch (e) { msg.textContent = e.message; return; }
  const cands = findCatnos(text); const barcode = findBarcode(text);
  $('#in-barcode').value = barcode; $('#in-catno').value = cands[0] || '';
  if (!cands.length && !barcode) {
    msg.textContent = 'Geen catalogusnummer herkend. Probeer een scherpere foto van dichterbij, of typ het nummer hieronder in.' +
      (text ? ' Gelezen tekst: ' + text.replace(/\s+/g, ' ').slice(0, 160) : '');
    return;
  }
  msg.textContent = (barcode ? 'Barcode ' + barcode + ' gelezen. ' : '') +
    (cands.length ? 'Mogelijke catalogusnummers. Tik op het juiste, of verbeter het hieronder:' : '');
  $('#catno-chips').innerHTML = cands.map(c => `<button class="chip" type="button" data-c="${esc(c)}">${esc(c)}</button>`).join('');
  if (barcode && await runSearch({ barcode }) !== 0) return;
  if (cands[0]) await runSearch({ catno: cands[0] });
}

/* ---------- Back-up ---------- */
function exportData() {
  const data = { app: 'collectie', versie: 1, geexporteerd: new Date().toISOString(), items: items.map(strip) };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = 'collectie-' + new Date().toISOString().slice(0, 10) + '.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  $('#backup-msg').textContent = items.length + ' items geëxporteerd.';
}
async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!data || !Array.isArray(data.items)) throw new Error();
    let n = 0;
    for (const it of data.items) { if (it && it.id && it.release) { await DB.put(it); n++; } }
    await load(); $('#backup-msg').textContent = n + ' items geïmporteerd (bestaande items met dezelfde id zijn bijgewerkt).';
  } catch { $('#backup-msg').textContent = 'Dit bestand is geen geldige back-up van de collectie.'; }
}

async function storageInfo() {
  const el = $('#storage-msg'); let txt = '';
  if (navigator.storage && navigator.storage.persist) {
    const p = await navigator.storage.persisted() || await navigator.storage.persist();
    txt += p ? 'Blijvende opslag is toegekend: Android ruimt je collectie niet vanzelf op. ' : 'Blijvende opslag is (nog) niet toegekend. Installeer de app op je startscherm en maak regelmatig een back-up. ';
  }
  if (navigator.storage && navigator.storage.estimate) {
    const e = await navigator.storage.estimate(); txt += 'In gebruik: ' + (e.usage / 1048576).toFixed(1) + ' MB.';
  }
  el.textContent = txt;
}

/* ---------- Navigatie ---------- */
function show(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === id));
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === id || (id === 'view-detail' && b.dataset.view === 'view-list')));
  if (id !== 'view-add') stopScan();
  if (id !== 'view-detail') justAdded = null;
  if (id === 'view-settings') storageInfo();
  window.scrollTo(0, 0);
}

/* ---------- Start ---------- */
async function init() {
  await DB.open(); await load();
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => show(b.dataset.view));
  let deb; $('#q').oninput = () => { clearTimeout(deb); deb = setTimeout(renderList, 120); };
  $('#f-format').onchange = renderList; $('#f-sort').onchange = renderList; $('#f-genre').onchange = renderList;
  $('#list').onclick = e => { const li = e.target.closest('.row'); if (li) openDetail(li.dataset.id); };
  $('#results').onclick = e => { const r = e.target.closest('.result'); if (r) addRelease(Number(r.dataset.rid)); };
  $('#btn-scan').onclick = startScan; $('#btn-stop').onclick = stopScan;
  $('#btn-shot').onclick = shootLabel; $('#btn-torch').onclick = toggleTorch;
  $('#catno-chips').onclick = e => {
    const b = e.target.closest('.chip'); if (!b) return;
    $('#in-catno').value = b.dataset.c; runSearch({ catno: b.dataset.c });
  };
  $('#in-ocr').value = settings.ocrMode;
  $('#in-ocr').onchange = () => { settings.ocrMode = $('#in-ocr').value; toast('Opgeslagen'); };
  $('#in-catphoto').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) searchFromLabel(f); };
  // camera uit als de app naar de achtergrond gaat (scherm uit, andere app)
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopScan(); });
  $('#btn-search').onclick = () => {
    const p = { barcode: $('#in-barcode').value, catno: $('#in-catno').value, q: $('#in-q').value, format: $('#in-format').value };
    if (!p.barcode.trim() && !p.catno.trim() && !p.q.trim()) { toast('Vul een barcode, catalogusnummer of artiest/titel in'); return; }
    runSearch(p);
  };
  $('#in-token').value = settings.token;
  $('#btn-token').onclick = async () => {
    settings.token = $('#in-token').value.trim();
    $('#token-msg').textContent = 'Controleren…';
    try { const me = await api('/oauth/identity'); $('#token-msg').textContent = 'Gekoppeld als ' + me.username + '.'; }
    catch (e) { $('#token-msg').textContent = e.message; }
  };
  $('#view-detail').addEventListener('click', e => {
    const b = e.target.closest('.namelink'); if (b) { e.preventDefault(); openPerson(Number(b.dataset.aid), b.dataset.name); }
  });
  $('#in-claude').value = settings.claudeKey;
  $('#btn-claude').onclick = async () => {
    const m = $('#claude-msg');
    const key = $('#in-claude').value.replace(/\s+/g, ''); // ook spaties/regeleinden midden in de sleutel weg
    claudeClient = null;
    if (!key) { settings.claudeKey = ''; m.textContent = 'Sleutel verwijderd.'; return; }
    const problem = checkClaudeKey(key);
    if (problem) { m.textContent = problem; return; }
    settings.claudeKey = key; $('#in-claude').value = key;
    m.textContent = 'Opgeslagen. Controleren bij Claude…';
    try { await (await claude()).models.list(); m.textContent = 'De sleutel werkt. Hij wordt gebruikt zodra je een foto laat lezen.'; }
    catch (e) {
      const st = e && e.status;
      m.textContent = st === 401 ? 'Claude kent deze sleutel niet. Kopieer de volledige sleutel opnieuw: hij is alleen te zien direct na het aanmaken. In de lijst met sleutels staat alleen een ingekorte versie; maak dan een nieuwe sleutel aan.'
        : st === 403 ? 'Deze sleutel heeft geen toegang. Controleer op platform.claude.com of de sleutel actief is.'
        : !navigator.onLine ? 'Opgeslagen, maar controleren lukt niet zonder internet.'
        : 'Opgeslagen, maar controleren lukte niet' + (st ? ' (fout ' + st + ')' : '') + '. Probeer het later nog eens.';
    }
  };
  $('#btn-export').onclick = exportData;
  $('#in-import').onchange = e => { if (e.target.files[0]) importData(e.target.files[0]); e.target.value = ''; };
  if (!settings.token) { show('view-settings'); $('#token-msg').textContent = 'Begin met het invullen van je Discogs-token.'; }
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    // altijd naar een nieuwe versie kijken (niet uit de browsercache), en bij een update de pagina één keer verversen
    const hadController = !!navigator.serviceWorker.controller; let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {});
  }
}
init();
