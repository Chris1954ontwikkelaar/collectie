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
};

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
    other: norm([r.year, r.released, r.country, ...(r.labels || []).flatMap(l => [l.name, l.catno]), ...r.genres, ...r.styles,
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
  return '';
}

/* ---------- Weergave: lijst ---------- */
function thumbOf(rel) {
  const img = (rel.images || []).find(i => i.type === 'primary') || (rel.images || [])[0];
  return img ? img.uri150 : '';
}
function formatLine(rel) {
  return (rel.formats || []).map(f => (f.qty > 1 ? f.qty + '× ' : '') + f.name + (f.descriptions.length ? ', ' + f.descriptions.join(', ') : '')).join(' + ');
}

function renderList() {
  const q = $('#q').value.trim();
  const terms = norm(q).split(/\s+/).filter(Boolean);
  const fmt = $('#f-format').value; const sort = $('#f-sort').value;
  let rows = items.map(it => ({ it, m: terms.length ? matchItem(it, terms) : { where: '' } })).filter(x => x.m);
  if (fmt === 'vinyl') rows = rows.filter(x => isVinyl(x.it.release));
  if (fmt === 'cd') rows = rows.filter(x => isCD(x.it.release));
  const key = {
    artist: x => norm(artistLine(x.it.release)).replace(/^the /, '') + ' ' + (x.it.release.year || 0),
    title: x => norm(x.it.release.title),
    year: x => String(x.it.release.year || 9999).padStart(4, '0'),
    added: x => String(9e15 - (x.it.added || 0)),
  }[sort];
  rows.sort((a, b) => key(a).localeCompare(key(b)));

  $('#count').textContent = items.length ? (terms.length || fmt ? rows.length + ' van ' : '') + items.length + (items.length === 1 ? ' item' : ' items') : '';
  $('#empty').classList.toggle('hidden', items.length > 0);
  $('#list').innerHTML = rows.slice(0, 500).map(({ it, m }) => {
    const r = it.release; const th = thumbOf(r);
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

function creditList(list) {
  if (!list || !list.length) return '';
  // groepeer per persoon
  const by = new Map();
  for (const c of list) { const k = c.name; if (!by.has(k)) by.set(k, []); by.get(k).push(c.role + (c.tracks ? ' [' + c.tracks + ']' : '')); }
  return '<ul class="credits">' + [...by].map(([n, roles]) => `<li>${esc(n)} <span class="role">– ${esc(roles.filter(Boolean).join(', '))}</span></li>`).join('') + '</ul>';
}

function renderDetail(item) {
  const r = item.release;
  const img = (r.images || []).find(i => i.type === 'primary') || (r.images || [])[0];
  const v = $('#view-detail');
  v.innerHTML = `<div class="detail">
    <button class="backbtn" id="btn-back">← Terug</button>
    ${img ? `<img class="cover" src="${esc(img.uri)}" alt="Hoes">` : ''}
    <h2>${esc(r.title)}</h2>
    <div class="artist">${esc(artistLine(r))}</div>
    <dl class="facts">
      ${r.released || r.year ? `<dt>Uitgegeven</dt><dd>${esc(r.released || r.year)}</dd>` : ''}
      ${r.country ? `<dt>Land</dt><dd>${esc(r.country)}</dd>` : ''}
      ${r.labels.length ? `<dt>Label</dt><dd>${esc(r.labels.map(l => l.name + ' – ' + l.catno).join('; '))}</dd>` : ''}
      <dt>Formaat</dt><dd>${esc(formatLine(r))}</dd>
      ${r.genres.length ? `<dt>Genre</dt><dd>${esc([...r.genres, ...r.styles].join(', '))}</dd>` : ''}
      ${r.barcodes.length ? `<dt>Barcode</dt><dd>${esc(r.barcodes[0])}</dd>` : ''}
    </dl>

    <div class="card">
      <h2>Mijn exemplaar</h2>
      <label>Staat<select id="d-staat">${CONDITIONS.map(c => `<option ${c === item.staat ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
      <label>Locatie in de kast<input id="d-locatie" value="${esc(item.locatie)}" placeholder="bijv. Kast 2, plank 3"></label>
      <label>Notities<textarea id="d-notities">${esc(item.notities)}</textarea></label>
      <button class="primary" id="btn-save">Opslaan</button>
      <button id="btn-del">Verwijderen</button>
    </div>

    <div class="card"><h2>Nummers</h2><ul class="tracks">
      ${r.tracklist.map(t => t.heading ? `<li><b>${esc(t.title)}</b></li>` : `<li><span class="pos">${esc(t.position)}</span>${esc(t.title)}<span class="dur">${esc(t.duration)}</span>
        ${t.artists.length ? `<div class="tc">${esc(t.artists.map(a => a.name).join(', '))}</div>` : ''}
        ${t.credits.length ? `<div class="tc">${esc(t.credits.map(c => c.name + (c.role ? ' (' + c.role + ')' : '')).join(', '))}</div>` : ''}</li>`).join('')}
    </ul></div>

    ${r.credits.length ? `<div class="card"><h2>Muzikanten en medewerkers</h2>${creditList(r.credits)}</div>` : ''}

    <div class="card"><h2>Recensies</h2>
      <p class="hint">Zoekt het album op bij bronnen met recensies. In een volgende versie verschijnt hier een gerangschikte lijst met scores.</p>
      <div class="links">${reviewLinks(r)}</div></div>

    ${r.notes ? `<div class="card"><h2>Notities bij de uitgave</h2><div class="notes">${esc(r.notes)}</div></div>` : ''}

    <p class="attrib"><a href="${esc(r.uri)}" target="_blank" rel="noopener">Data provided by Discogs.</a>
      Ververst: ${item.refreshed ? new Date(item.refreshed).toLocaleString('nl-NL') : 'onbekend'}</p>
  </div>`;

  $('#btn-back').onclick = () => show('view-list');
  $('#btn-save').onclick = async () => {
    item.staat = $('#d-staat').value; item.locatie = $('#d-locatie').value.trim(); item.notities = $('#d-notities').value;
    delete item._idx; await DB.put(strip(item)); toast('Opgeslagen'); renderList();
  };
  $('#btn-del').onclick = async () => {
    if (!confirm('Dit exemplaar uit je collectie verwijderen?')) return;
    await DB.del(item.id); items = items.filter(i => i.id !== item.id); renderList(); show('view-list'); toast('Verwijderd');
  };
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
async function runSearch(params) {
  const box = $('#results');
  box.innerHTML = '<p class="hint">Zoeken op Discogs…</p>';
  try {
    const data = await searchDiscogs(params);
    const res = data.results || [];
    if (!res.length) { box.innerHTML = '<p class="hint">Niets gevonden. Probeer het catalogusnummer of artiest en titel.</p>'; return; }
    box.innerHTML = `<p class="hint">${res.length} uitgave(n) gevonden. Kies de juiste persing:</p>` + res.map(x => `
      <div class="result" data-rid="${x.id}">
        ${x.thumb ? `<img class="thumb" loading="lazy" src="${esc(x.thumb)}" alt="">` : '<div class="thumb"></div>'}
        <div class="meta"><div class="t">${esc(x.title)}</div>
        <div class="s">${esc([x.year, x.country, (x.label || [])[0], x.catno, (x.format || []).join(', ')].filter(Boolean).join(' · '))}</div>
        ${items.some(i => i.releaseId === x.id) ? '<div class="match">Staat al in je collectie</div>' : ''}</div>
      </div>`).join('');
  } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; }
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
    openDetail(item.id);
  } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; }
}

/* ---------- Barcode scannen ---------- */
let stream = null, scanning = false;
async function startScan() {
  const msg = $('#scan-msg');
  if (!('BarcodeDetector' in window)) {
    msg.textContent = 'Deze browser kan geen barcodes lezen. Gebruik Chrome op Android, of typ de barcode hieronder in.'; return;
  }
  try {
    const detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } } });
    const video = $('#video'); video.srcObject = stream; await video.play();
    $('#scanner').classList.remove('hidden'); $('#btn-scan').classList.add('hidden'); $('#btn-stop').classList.remove('hidden');
    msg.textContent = 'Houd de barcode in beeld, op ongeveer 15 cm.';
    scanning = true;
    const tick = async () => {
      if (!scanning) return;
      try {
        const codes = await detector.detect(video);
        if (codes.length) {
          const code = codes[0].rawValue; stopScan();
          if (navigator.vibrate) navigator.vibrate(80);
          $('#in-barcode').value = code; msg.textContent = 'Barcode gelezen: ' + code;
          runSearch({ barcode: code }); return;
        }
      } catch {}
      setTimeout(tick, 200);
    };
    tick();
  } catch (e) {
    msg.textContent = 'Camera niet beschikbaar: geef toestemming voor de camera, en open de app via https.';
  }
}
function stopScan() {
  scanning = false;
  if (stream) stream.getTracks().forEach(t => t.stop()); stream = null;
  $('#scanner').classList.add('hidden'); $('#btn-scan').classList.remove('hidden'); $('#btn-stop').classList.add('hidden');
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
  if (id === 'view-settings') storageInfo();
  window.scrollTo(0, 0);
}

/* ---------- Start ---------- */
async function init() {
  await DB.open(); await load();
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => show(b.dataset.view));
  let deb; $('#q').oninput = () => { clearTimeout(deb); deb = setTimeout(renderList, 120); };
  $('#f-format').onchange = renderList; $('#f-sort').onchange = renderList;
  $('#list').onclick = e => { const li = e.target.closest('.row'); if (li) openDetail(li.dataset.id); };
  $('#results').onclick = e => { const r = e.target.closest('.result'); if (r) addRelease(Number(r.dataset.rid)); };
  $('#btn-scan').onclick = startScan; $('#btn-stop').onclick = stopScan;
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
  $('#btn-export').onclick = exportData;
  $('#in-import').onchange = e => { if (e.target.files[0]) importData(e.target.files[0]); e.target.value = ''; };
  if (!settings.token) { show('view-settings'); $('#token-msg').textContent = 'Begin met het invullen van je Discogs-token.'; }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
