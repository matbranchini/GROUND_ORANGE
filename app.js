const STORAGE_KEY='go_portfolio_overrides_v1';
const monthFmt=new Intl.DateTimeFormat('it-IT',{year:'numeric',month:'2-digit'});
const eurFmt=new Intl.NumberFormat('it-IT',{style:'currency',currency:'EUR'});
const pctFmt=new Intl.NumberFormat('it-IT',{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2});
const d=(s)=>new Date(s+'T00:00:00');
const fmtE=(v)=>eurFmt.format(Number(v||0));
const fmtP=(v)=>pctFmt.format(Number(v||0));

// Google Sheet ID per dati live
const GOOGLE_SHEET_ID = '1-3VnoZFcq42JWV0uzHbrP-aFe5mr8UfWfXsd6WwgYKE';

function parseCSVRow(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;
  
  for (let c = 0; c < line.length; c++) {
    const char = line[c];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseNumber(cellValue) {
  if (!cellValue || cellValue === '') return null;
  // Rimuovi virgolette e simboli
  let clean = cellValue.replace(/"/g, '').replace(/[€$£%\s]/g, '');
  // Formato italiano: "39.646,07871" -> 39646.07871 o "39646,07871" -> 39646.07871
  clean = clean.replace(/\./g, '').replace(',', '.');
  const num = parseFloat(clean);
  return isNaN(num) ? null : num;
}

// Scheda del foglio Google con solo Ticker | Prezzo | Chiusura ieri (valuta originale)
const PRICES_SHEET = 'Prezzi';
const FX_TICKER = 'CURRENCY:USDEUR';
const CASH_TICKER = 'CASH';

async function fetchSheetPrices() {
  try {
    const url = `https://docs.google.com/spreadsheets/d/${GOOGLE_SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(PRICES_SHEET)}`;
    const res = await fetch(url, { mode: 'cors' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const lines = (await res.text()).split('\n').filter(l => l.trim());
    const prices = {};
    for (const line of lines.slice(1)) {
      const [ticker, price, prev] = parseCSVRow(line);
      if (ticker) prices[ticker.toUpperCase()] = { price: parseNumber(price), prev: parseNumber(prev) };
    }
    return prices;
  } catch (e) {
    console.error('Errore lettura prezzi Google Sheet:', e);
    return null;
  }
}

function computePortfolio(cfg, prices) {
  const fx = prices?.[FX_TICKER]?.price || cfg.usd_eur_fallback;
  const rows = cfg.holdings.map(h => {
    // Liquidità nel conto: vale sempre 1 € per unità, nessun prezzo da cercare
    if (h.ticker === CASH_TICKER) {
      return { ...h, live: true, priceEur: 1, avgEur: 1, value: h.qty, gain: h.qty - h.cost_eur, gainPct: 0, daily: 0 };
    }
    const p = prices?.[String(h.ticker).toUpperCase()];
    const live = p != null && p.price != null;
    const rate = h.currency === 'EUR' ? 1 : fx;
    const priceEur = (live ? p.price : h.last_price) * rate;
    const value = h.qty * priceEur;
    const gain = value - h.cost_eur;
    const daily = live && p.prev != null ? (p.price - p.prev) * h.qty * rate : 0;
    return { ...h, live, priceEur, avgEur: h.cost_eur / h.qty, value, gain, gainPct: h.cost_eur ? gain / h.cost_eur : 0, daily };
  }).sort((a, b) => b.value - a.value);
  const sum = k => rows.reduce((t, r) => t + r[k], 0);
  const value = sum('value'), daily = sum('daily');
  // Liquidità (righe CASH) separata dai titoli: carico, utile e quota fondo riguardano solo i titoli
  const cash = rows.filter(r => r.ticker === CASH_TICKER).reduce((t, r) => t + r.value, 0);
  const invested = value - cash;
  const cost = rows.filter(r => r.ticker !== CASH_TICKER).reduce((t, r) => t + r.cost_eur, 0);
  const share = Number(cfg.fund_share || 1);
  return { rows, value, invested, cash, cost, gain: invested - cost, daily, share, fx, fundValue: invested * share, fundDaily: daily * share, liveCount: rows.filter(r => r.live).length };
}

let holdingsCfg = null;
async function loadPortfolio() {
  holdingsCfg ??= await fetch('holdings.json').then(r => r.json());
  const prices = await fetchSheetPrices();
  return computePortfolio(holdingsCfg, prices);
}

const signClass = v => v > 0 ? 'positive' : v < 0 ? 'negative' : '';
// Pagina corrente: "public" (index.html) oppure "mb" (mb.html, dati reali e sezioni private)
const PAGE = document.body.dataset.page || 'public';
const isPrivateView = () => PAGE === 'mb';
let chartAccounts;

// ---- Storico giornaliero (history.json, aggiornato ogni sera dalla GitHub Action) ----
let historyData = null;
let histRange = 'YTD'; // 1D 5D 1M 6M YTD 1Y 5Y MAX (default YTD); grafico Andamento solo in mb.html
let histCtx = null;
let chartHist;
const localToday = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD nel fuso locale
const addMonths = (s, n) => { const d = new Date(s); d.setMonth(d.getMonth() + n); return d.toLocaleDateString('sv-SE'); };

// Punti {d: 'YYYY-MM-DD', ...} ordinati: restituisce quelli del periodo scelto.
// 1D/5D = ultime 1/5 sedute; per gli altri periodi il primo punto è l'ultimo prima dell'inizio (base del confronto).
function rangeFilter(points, range) {
  if (!points.length || range === 'MAX') return points;
  if (range === '1D') return points.slice(-2);
  if (range === '5D') return points.slice(-6);
  const today = localToday();
  const cutoff = { '1M': addMonths(today, -1), '6M': addMonths(today, -6), '1Y': addMonths(today, -12), '5Y': addMonths(today, -60), YTD: today.slice(0, 4) + '-01-01' }[range];
  const i = points.findIndex(p => p.d >= cutoff);
  if (i < 0) return points.slice(-1);
  return points.slice(Math.max(0, i - 1));
}

async function loadHistory() {
  historyData ??= await fetch('history.json', { cache: 'no-store' })
    .then(r => (r.ok ? r.json() : { items: [] }))
    .catch(() => ({ items: [] }));
}

function renderHistory() {
  if (!histCtx || !historyData) return;
  const { pf } = histCtx;
  const today = localToday();
  // Il punto di oggi viene dal calcolo live, così la linea arriva sempre al valore attuale.
  // v = solo titoli (i; le righe vecchie senza "i" non avevano liquidità), t = totale con liquidità
  const all = historyData.items.filter(i => i.d < today).map(i => ({ d: i.d, v: i.i ?? i.v, c: i.c, t: i.v }))
    .concat([{ d: today, v: pf.invested, c: pf.cost, t: pf.value }]);
  const span = daysBetween(all[0].d, today);
  document.querySelectorAll('#hist-filters .filter-btn').forEach(b => b.classList.toggle('active', b.dataset.range === histRange));

  const pts = rangeFilter(all, histRange);
  const first = pts[0], last = pts[pts.length - 1];
  const chg = last.v - first.v;
  const chgEl = document.getElementById('hist-chg');
  chgEl.textContent = pts.length > 1 ? `${chg >= 0 ? '+' : ''}${fmtE(chg)} (${chg >= 0 ? '+' : ''}${fmtP(first.v ? last.v / first.v - 1 : 0)})` : '';
  chgEl.className = 'hist-chg ' + signClass(chg);
  document.getElementById('hist-note').textContent = pts.length > 1
    ? `Storico giornaliero dal ${fmtD(all[0].d)}, aggiornato ogni sera dopo la chiusura di Wall Street. ` +
      'Linea blu = totale con liquidità, area = investito (titoli), tratteggiata = valore di carico. La variazione in alto è dei soli titoli.'
    : `Storico in costruzione dal ${fmtD(all[0].d)}: il grafico si riempie un punto ogni sera.`;

  const color = chg >= 0 ? '#4ade80' : '#f87171';
  const label = d => (span > 365 ? fmtD(d) : fmtD(d).slice(0, 5));
  const pr = pts.length > 40 ? 0 : 3;
  chartHist?.destroy();
  chartHist = new Chart(document.getElementById('chartHistory'), {
    type: 'line',
    data: {
      labels: pts.map(i => label(i.d)),
      datasets: [
        { label: 'Totale (con liquidità)', data: pts.map(i => i.t), borderColor: '#4f8cff', backgroundColor: '#4f8cff', fill: false, tension: 0.2, borderWidth: 2, pointRadius: pr },
        { label: 'Investito', data: pts.map(i => i.v), borderColor: color, backgroundColor: color + '22', fill: true, tension: 0.2, borderWidth: 2, pointRadius: pr },
        { label: 'Carico', data: pts.map(i => i.c), borderColor: '#9aa4b2', borderDash: [5, 4], borderWidth: 1.5, pointRadius: 0, fill: false }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { color: '#e7eaf0' } }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${fmtE(c.parsed.y)}` } } },
      scales: {
        y: { beginAtZero: false, ticks: { color: '#9aa4b2', callback: v => fmtE(v) }, grid: { color: '#243046' } },
        x: { ticks: { color: '#9aa4b2', maxTicksLimit: 8 }, grid: { display: false } }
      }
    }
  });
}

function initHistoryFilters() {
  document.querySelectorAll('#hist-filters .filter-btn').forEach(b => b.addEventListener('click', () => {
    histRange = b.dataset.range;
    renderHistory();
  }));
}
// Colonne "Totale" e "Oggi" della tabella posizioni: variazione % (default) oppure utile in €
let pfMode = 'pct';
let pfRows = [];

// Ordinamento: "Totale" e "Oggi" ordinano per % o per € a seconda della vista attiva
let pfSort = { key: 'value', dir: -1 };
const sortValue = (r, key) => {
  const prev = r.value - r.daily;
  if (key === 'total') return pfMode === 'pct' ? r.gainPct : r.gain;
  if (key === 'today') return pfMode === 'pct' ? (prev ? r.daily / prev : 0) : r.daily;
  return r[key];
};

// Google Finance usa TITOLO:BORSA (es. PST:BIT), i nostri ticker sono BORSA:TITOLO; la liquidità non ha pagina
const googleFinanceUrl = ticker => {
  const [exchange, symbol] = String(ticker).split(':');
  return symbol ? `https://www.google.com/finance/quote/${encodeURIComponent(symbol)}:${encodeURIComponent(exchange)}` : null;
};

function renderPositionsTable(rows = pfRows) {
  pfRows = rows;
  const sorted = [...rows].sort((a, b) => {
    const x = sortValue(a, pfSort.key), y = sortValue(b, pfSort.key);
    return (typeof x === 'string' ? x.localeCompare(y, 'it') : x - y) * pfSort.dir;
  });
  document.querySelectorAll('#tablePortfolio th[data-sort]').forEach(th => {
    const label = th.textContent.replace(/ [▲▼]$/, '');
    const active = th.dataset.sort === pfSort.key;
    th.textContent = active ? `${label} ${pfSort.dir > 0 ? '▲' : '▼'}` : label;
    th.classList.toggle('sorted', active);
  });
  const fmt = (eur, pct) => pfMode === 'pct' ? fmtP(pct) : fmtE(eur);
  const tbody = document.querySelector('#tablePortfolio tbody');
  tbody.innerHTML = '';
  for (const r of sorted) {
    const prev = r.value - r.daily;
    const tr = document.createElement('tr');
    const gUrl = googleFinanceUrl(r.ticker);
    if (gUrl) {
      tr.className = 'row-link';
      tr.title = 'Apri su Google Finance';
      tr.addEventListener('click', () => window.open(gUrl, '_blank', 'noopener'));
    }
    tr.innerHTML = `<td>${r.name}${r.live ? '' : ' *'}<div class="muted">${r.account} · ${r.ticker}</div></td>`
      + `<td class="${signClass(r.daily)}">${fmt(r.daily, prev ? r.daily / prev : 0)}</td>`
      + `<td class="${signClass(r.gain)}">${fmt(r.gain, r.gainPct)}</td>`
      + `<td>${fmtE(r.priceEur)}</td><td>${fmtE(r.value)}</td>`
      + `<td>${r.qty.toLocaleString('it-IT', { maximumFractionDigits: 6 })}</td><td>${fmtE(r.avgEur)}</td>`;
    tbody.appendChild(tr);
  }
}

function setPositionsMode(mode) {
  pfMode = mode;
  document.querySelectorAll('#pf-mode-filters .filter-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  renderPositionsTable();
}

function initPositionsMode() {
  document.querySelectorAll('#pf-mode-filters .filter-btn').forEach(b => b.addEventListener('click', () => setPositionsMode(b.dataset.mode)));
  document.querySelectorAll('#tablePortfolio th[data-sort]').forEach(th => th.addEventListener('click', () => {
    const key = th.dataset.sort;
    // Primo clic: testo A→Z, numeri dal più grande; clic successivi invertono
    pfSort = pfSort.key === key ? { key, dir: -pfSort.dir } : { key, dir: key === 'name' ? 1 : -1 };
    renderPositionsTable();
  }));
}

function renderPortfolio(pf) {
  const set = (id, txt, v) => { const el = document.getElementById(id); el.textContent = txt; el.className = el.className.replace(/\b(positive|negative)\b/g, '').trim() + (v != null ? ' ' + signClass(v) : ''); };
  // Vista pubblica: totali già moltiplicati per la quota fondo; con ?mb i totali reali
  const full = isPrivateView();
  const k = full ? 1 : pf.share;
  // Pagina pubblica: solo titoli × quota fondo. mb: totale (titoli + liquidità) con il dettaglio
  set('pf-value', fmtE(full ? pf.value : pf.invested * k));
  if (full) set('pf-split', `Investito ${fmtE(pf.invested)} · Liquidità ${fmtE(pf.cash)}`);
  else set('pf-fund', `Quota fondo (${fmtP(pf.share)})`);
  set('pf-cost', fmtE(pf.cost * k));
  set('pf-gain', fmtE(pf.gain * k), pf.gain);
  set('pf-gain-pct', fmtP(pf.cost ? pf.gain / pf.cost : 0), pf.gain);
  set('pf-daily', fmtE(pf.daily * k), pf.daily);
  set('pf-daily-pct', fmtP(pf.invested - pf.daily ? pf.daily / (pf.invested - pf.daily) : 0), pf.daily);
  document.getElementById('pf-status').textContent =
    `Prezzi live: ${pf.liveCount}/${pf.rows.length} titoli · aggiornato ${new Date().toLocaleString('it-IT')}` +
    (full && pf.liveCount < pf.rows.length ? ' · * = prezzo di riserva (ticker non trovato nel foglio)' : '');

  histCtx = { pf };
  if (document.getElementById('chartHistory')) loadHistory().then(renderHistory); // grafico Andamento solo in mb.html
  if (!isPrivateView()) return;

  renderPositionsTable(pf.rows);
  const byAccount = new Map();
  for (const r of pf.rows) byAccount.set(r.account, (byAccount.get(r.account) || 0) + r.value);
  chartAccounts?.destroy();
  chartAccounts = new Chart(document.getElementById('chartAccounts'), {
    type: 'doughnut',
    data: { labels: [...byAccount.keys()], datasets: [{ data: [...byAccount.values()] }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { color: '#e7eaf0' } } } }
  });
}

let lastPf = null;

async function refreshPortfolio(contribCum) {
  const setText = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
  setText('kpi-live-total', 'Caricamento...');
  setText('pf-value', 'Caricamento...');
  try {
    const pf = await loadPortfolio();
    lastPf = pf;
    renderPortfolio(pf);
    if (document.getElementById('live')) renderLive(pf, contribCum);
    if (document.getElementById('dividends')?.classList.contains('active')) renderDividends();
  } catch (e) {
    console.error('Errore portafoglio:', e);
    setText('kpi-live-total', 'Dati non disponibili');
    setText('pf-value', 'Dati non disponibili');
  }
}

// ---- Dividendi (solo vista ?mb) ----
const fmtD = s => s.split('-').reverse().join('/');
const addYear = s => { const [y, m, d] = s.split('-'); return `${Number(y) + 1}-${m}-${d}`; };
let dividendsData = null;

// Prossimi 12 mesi per data di PAGAMENTO: stacchi degli ultimi 12 mesi spostati avanti di un anno (stimati);
// se Yahoo conosce già il prossimo stacco lo usa al posto della stima più vicina (confermato),
// incluso uno già staccato ma non ancora pagato.
const DAY = 864e5;
const addDays = (s, n) => new Date(new Date(s).getTime() + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / DAY);

function projectDividends(item, today, end) {
  // Giorni tra stacco e pagamento: quelli annunciati se noti, altrimenti 2 per Borsa Italiana e 14 per gli altri
  const defaultGap = (item.yahoo || '').endsWith('.MI') ? 2 : 14;
  const gap = item.ex_date && item.pay_date ? Math.min(Math.max(daysBetween(item.ex_date, item.pay_date), 0), 60) : defaultGap;
  // Lo stesso stacco può comparire due volte nella finestra di 12 mesi (es. 04/12/2025 e 03/12/2026):
  // tiene solo il più recente di ogni "appuntamento" annuale. Tolleranza = metà dell'intervallo tra pagamenti.
  const history = item.history || [];
  const tolerance = Math.min(45, Math.floor(365 / Math.max(history.length, 1) / 2));
  const kept = [];
  for (const [d, amount] of [...history].sort((a, b) => b[0].localeCompare(a[0]))) {
    if (!kept.some(k => Math.abs(daysBetween(addYear(d), k.d)) <= tolerance)) kept.push({ d, amount });
  }
  const events = kept.map(({ d, amount }) => {
    const ex = addYear(d);
    return { date: ex, pay: addDays(ex, gap), amount, confirmed: false };
  });
  if (item.ex_date) {
    const pay = item.pay_date || addDays(item.ex_date, gap);
    if (pay >= today) {
      const dist = e => Math.abs(daysBetween(e.date, item.ex_date));
      const near = events.filter(e => dist(e) <= 45).sort((a, b) => dist(a) - dist(b))[0];
      const lastAmount = kept.find(k => k.d === item.ex_date)?.amount ?? item.last_amount;
      if (near) Object.assign(near, { date: item.ex_date, pay, confirmed: true });
      else if (lastAmount) events.push({ date: item.ex_date, pay, amount: lastAmount, confirmed: true });
    }
  }
  return events.filter(e => e.pay >= today && e.pay <= end);
}

function computeDividends(cfg, data, pf) {
  const today = new Date().toISOString().slice(0, 10);
  const end = addYear(today);
  const taxes = cfg.dividend_tax || {};
  const rows = [];
  for (const h of cfg.holdings) {
    const item = data.items?.[h.ticker];
    if (!item) continue;
    const cur = item.currency || h.currency;
    const rate = cur === 'EUR' ? 1 : cur === 'USD' ? pf.fx : null;
    if (rate == null) continue;
    const tax = taxes[h.account] ?? 0.26;
    const posValue = pf.rows.find(r => r.ticker === h.ticker && r.account === h.account)?.value || 0;
    for (const e of projectDividends(item, today, end)) {
      const gross = h.qty * e.amount * rate;
      const net = gross * (1 - tax);
      // Resa netta del singolo pagamento rispetto al valore attuale della posizione
      rows.push({ ...e, name: h.name, account: h.account, qty: h.qty, cur, tax, gross, net, netYield: posValue ? net / posValue : 0 });
    }
  }
  rows.sort((a, b) => a.pay.localeCompare(b.pay));
  const gross = rows.reduce((t, r) => t + r.gross, 0), net = rows.reduce((t, r) => t + r.net, 0);
  return { rows, gross, net, payers: new Set(rows.map(r => r.name)).size };
}

async function renderDividends() {
  if (!lastPf || !holdingsCfg) return;
  try {
    dividendsData ??= await fetch('dividends.json', { cache: 'no-store' }).then(r => r.json());
  } catch (e) {
    document.getElementById('div-net').textContent = 'Dati non disponibili';
    return;
  }
  const dv = computeDividends(holdingsCfg, dividendsData, lastPf);
  // Storico per anno (dividendi_storici.json) con accanto la stima dei prossimi 12 mesi
  divEstimate = dv.net;
  try {
    divHistory ??= await fetch('dividendi_storici.json', { cache: 'no-store' }).then(r => r.json());
  } catch { /* senza storico il grafico mostra solo la stima */ }
  renderDividendYears(divHistory);
  const txt = (id, t) => document.getElementById(id).textContent = t;
  txt('div-net', fmtE(dv.net));
  txt('div-net-yield', `Rendimento netto ${fmtP(lastPf.invested ? dv.net / lastPf.invested : 0)} sul valore investito`);
  txt('div-gross', fmtE(dv.gross));
  txt('div-tax', `Tasse stimate ${fmtE(dv.gross - dv.net)}`);
  const next = dv.rows[0];
  txt('div-next', next ? fmtD(next.pay) : '—');
  txt('div-next-sub', next ? `${next.name} · ${fmtE(next.net)} netti${next.confirmed ? '' : ' (stima)'}` : 'Nessun pagamento previsto');
  txt('div-count', `${dv.payers} / ${holdingsCfg.holdings.length}`);
  txt('div-updated', `Dati Yahoo aggiornati al ${fmtD(dividendsData.updated)}`);

  const tbody = document.querySelector('#tableDividends tbody');
  tbody.innerHTML = '';
  for (const r of dv.rows) {
    const tr = document.createElement('tr');
    if (!r.confirmed) tr.className = 'div-estimated';
    tr.innerHTML = `<td>${fmtD(r.pay)}<div class="muted">${r.confirmed ? 'confermato' : 'stimato'}</div></td>`
      + `<td>${r.name}<div class="muted">${r.account}</div></td>`
      + `<td class="positive">${fmtE(r.net)}</td><td>${fmtP(r.netYield)}</td>`
      + `<td>${r.amount.toLocaleString('it-IT', { maximumFractionDigits: 4 })} ${r.cur}</td>`
      + `<td>${r.qty.toLocaleString('it-IT', { maximumFractionDigits: 6 })}</td><td>${fmtD(r.date)}</td><td>${fmtP(r.tax)}</td>`;
    tbody.appendChild(tr);
  }
}

function renderLive(pf, contribCum) {
  document.getElementById('kpi-live-contrib').textContent = fmtE(contribCum);
  document.getElementById('kpi-live-total').textContent = fmtE(pf.fundValue);
  if (contribCum > 0) {
    document.getElementById('kpi-live-perf').textContent = fmtP(pf.fundValue / contribCum - 1);
    document.getElementById('kpi-live-perf-eur').textContent = fmtE(pf.fundValue - contribCum);
  }
  document.getElementById('kpi-live-daily').textContent = fmtP(pf.fundValue - pf.fundDaily ? pf.fundDaily / (pf.fundValue - pf.fundDaily) : 0);
  document.getElementById('kpi-live-daily-eur').textContent = fmtE(pf.fundDaily);
  document.getElementById('kpi-live-time').textContent = new Date().toLocaleString('it-IT');
}

function loadOverrides(){
  try{const raw=localStorage.getItem(STORAGE_KEY);return raw?JSON.parse(raw):{transactions:[],market_snapshots:[]};}
  catch{return {transactions:[],market_snapshots:[]};}
}
function mergeData(base,ov){
  const out=structuredClone(base);
  out.transactions=[...(base.transactions||[]),...(ov.transactions||[])].sort((a,b)=>d(a.date)-d(b.date));
  out.market_snapshots=[...(base.market_snapshots||[]),...(ov.market_snapshots||[])].sort((a,b)=>d(a.date)-d(b.date));
  return out;
}

function perfDerived(snaps){
  let realized=0; const out=[];
  for(const s of snaps){
    // Escludi i resoconti annuali (period length = 4 come "2023", "2024") dal calcolo realized
    const isYearlySummary = s.period && s.period.length === 4;
    if (!isYearlySummary) {
      realized += Number(s.dividends_net||0)+Number(s.cap_gains_net||0);
    }
    const A=Number(s.contrib_cum||0); const G=Number(s.market_value_gross||0);
    const D=s.realized_cum_net == null ? realized : Number(s.realized_cum_net);
    const E=s.realized_pct == null ? (A?D/A:0) : Number(s.realized_pct);
    const F=s.invested_cum == null ? A+D : Number(s.invested_cum);
    const H=s.perf_eur == null ? G-A : Number(s.perf_eur);
    const I=s.perf_pct == null ? (A?H/A:0) : Number(s.perf_pct);
    out.push({...s, realized_cum_net:D, realized_pct:E, invested_cum:F, perf_eur:H, perf_pct:I});
  }
  return out;
}

function groupContrib(transactions){
  const map=new Map();
  for(const t of transactions){
    if(t.type!=='contribution') continue;
    const k=monthFmt.format(d(t.date));
    map.set(k,(map.get(k)||0)+Number(t.amount||0));
  }
  return [...map.entries()].sort((a,b)=>a[0].localeCompare(b[0]));
}

function investorTotals(investors,transactions){
  // Usa direttamente contributions_total e ownership_pct dagli investors
  const totals=new Map(investors.map(i=>[i.id, Number(i.contributions_total || 0)]));
  const totalFund=[...totals.values()].reduce((a,b)=>a+b,0);
  return {totals,totalFund};
}

function initTabs(){
  document.querySelectorAll('.tab').forEach(btn=>{
    btn.addEventListener('click',()=>{
      document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
      document.getElementById(btn.dataset.tab).classList.add('active');
    });
  });
}

let chartValue, chartPerf, chartContrib, chartDividends;
let fullPerfData = [];
let currentFilters = { value: '1Y', perf: '1Y', dividends: '5Y' };

function filterByRange(data, range) {
  if (range === 'MAX' || !data.length) return data;
  const now = new Date();
  let cutoff;
  switch(range) {
    case '1M': cutoff = new Date(now.getFullYear(), now.getMonth() - 1, now.getDate()); break;
    case 'YTD': cutoff = new Date(now.getFullYear(), 0, 1); break;
    case '1Y': cutoff = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate()); break;
    case '3Y': cutoff = new Date(now.getFullYear() - 3, now.getMonth(), now.getDate()); break;
    case '5Y': cutoff = new Date(now.getFullYear() - 5, now.getMonth(), now.getDate()); break;
    default: return data;
  }
  return data.filter(x => d(x.date) >= cutoff);
}

function filterYearsByRange(range) {
  const now = new Date();
  let minYear;
  switch(range) {
    case '1Y': minYear = now.getFullYear() - 1; break;
    case '3Y': minYear = now.getFullYear() - 3; break;
    case '5Y': minYear = now.getFullYear() - 5; break;
    default: minYear = 0; // MAX
  }
  return minYear;
}

function renderValueChart(perf) {
  // Filter out yearly summary rows (period length = 4 like "2023", "2024")
  const monthlyOnly = perf.filter(x => !x.period || x.period.length !== 4);
  const filtered = filterByRange(monthlyOnly, currentFilters.value);
  const labels = filtered.map(x => x.date);
  chartValue?.destroy();
  chartValue = new Chart(document.getElementById('chartValue'), {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Contribuzioni CUM (A)', data: filtered.map(x => x.contrib_cum), borderWidth: 2 },
        { label: 'Valore Mercato (G)', data: filtered.map(x => x.market_value_gross), borderWidth: 2 }
      ]
    },
    options: { responsive: true, maintainAspectRatio: false, scales: { x: { display: false } } }
  });
}

function renderPerfChart(perf) {
  // Filter out yearly summary rows (period length = 4 like "2023", "2024")
  const monthlyOnly = perf.filter(x => !x.period || x.period.length !== 4);
  const filtered = filterByRange(monthlyOnly, currentFilters.perf);
  const labels = filtered.map(x => x.date);
  chartPerf?.destroy();
  chartPerf = new Chart(document.getElementById('chartPerf'), {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Performance % (I)', data: filtered.map(x => x.perf_pct * 100), borderWidth: 2 }
      ]
    },
    options: { responsive: true, maintainAspectRatio: false, scales: { x: { display: false }, y: { ticks: { callback: v => v + '%' } } } }
  });
}

function renderDividendsChart(perf) {
  // Applica filtro temporale basato su anni
  const range = currentFilters.dividends || '5Y';
  const minYear = filterYearsByRange(range);
  
  // Get yearly records (period length = 4 means year only like "2023")
  const yearlyRecords = perf.filter(s => s.period && s.period.length === 4 && parseInt(s.period) >= minYear);
  
  // Get years that have yearly summaries
  const yearsWithSummary = new Set(yearlyRecords.map(s => s.period));
  
  // Calculate partial year from monthly data (for current year without summary)
  const monthlyRecords = perf.filter(s => s.period && s.period.length === 7); // "2026-01" format
  const partialYearDivMap = new Map();
  const partialYearCGMap = new Map();
  for (const s of monthlyRecords) {
    const year = s.period.substring(0, 4);
    if (!yearsWithSummary.has(year) && parseInt(year) >= minYear) {
      partialYearDivMap.set(year, (partialYearDivMap.get(year) || 0) + Number(s.dividends_net || 0));
      partialYearCGMap.set(year, (partialYearCGMap.get(year) || 0) + Number(s.cap_gains_net || 0));
    }
  }
  
  // Combine yearly summaries + partial years
  let years = yearlyRecords.map(s => s.period);
  let yearlyDividends = yearlyRecords.map(s => Number(s.dividends_net || 0));
  let yearlyCapGains = yearlyRecords.map(s => Number(s.cap_gains_net || 0));
  
  // Add partial years (like 2026)
  for (const [year, div] of partialYearDivMap) {
    years.push(year);
    yearlyDividends.push(div);
    yearlyCapGains.push(partialYearCGMap.get(year) || 0);
  }
  
  // Sort by year
  const combined = years.map((y, i) => ({ year: y, div: yearlyDividends[i], cg: yearlyCapGains[i] })).sort((a, b) => a.year.localeCompare(b.year));
  years = combined.map(c => c.year);
  yearlyDividends = combined.map(c => c.div);
  yearlyCapGains = combined.map(c => c.cg);
  
  // Calculate cumulative
  let cumDiv = 0;
  let cumCG = 0;
  const cumDividends = yearlyDividends.map(v => { cumDiv += v; return cumDiv; });
  const cumCapGains = yearlyCapGains.map(v => { cumCG += v; return cumCG; });
  const cumTotal = cumDividends.map((v, i) => v + cumCapGains[i]);
  
  chartDividends?.destroy();
  chartDividends = new Chart(document.getElementById('chartDividends'), {
    type: 'bar',
    data: {
      labels: years,
      datasets: [
        { label: 'Dividendi Anno', data: yearlyDividends, backgroundColor: 'rgba(54, 162, 235, 0.7)', borderWidth: 1, order: 3 },
        { label: 'Plusvalenze Anno', data: yearlyCapGains, backgroundColor: 'rgba(255, 159, 64, 0.7)', borderWidth: 1, order: 3 },
        { label: 'Ricavi CUM (Netto)', data: cumTotal, type: 'line', borderColor: 'rgba(75, 192, 192, 1)', borderWidth: 2, order: 1, fill: false }
      ]
    },
    options: { 
      responsive: true, 
      maintainAspectRatio: false, 
      scales: { 
        x: { display: true, stacked: true }, 
        y: { stacked: true } 
      } 
    }
  });
}

function renderCharts(perf) {
  fullPerfData = perf;
  renderValueChart(perf);
  renderPerfChart(perf);
  renderDividendsChart(perf);
}

// ---- Analisi: tu vs FTSE All-World da analisi.json (mb.html, scheda Analisi) ----
// Valore giornaliero da history.json (+ valore live di oggi), movimenti (bonifici in/out) da analisi.json.
// Lo stesso denaro (valore di partenza + ogni movimento nella sua data) viene "investito" anche nell'ETF indice.
let benchData = null; // benchmark.json: { name, prices: [[date, close], ...] }
let chartAnalysis, chartDivYears;
let analysisData = null;

// Prezzo dell'indice: ultimo disponibile fino a quella data (valutazione) o primo da quella data (acquisto)
function benchPrice(date, onOrAfter) {
  const p = benchData?.prices;
  if (!p?.length) return null;
  if (onOrAfter) return (p.find(x => x[0] >= date) || p[p.length - 1])[1];
  let v = p[0][1];
  for (const [d, c] of p) { if (d > date) break; v = c; }
  return v;
}

// XIRR: tasso annuo che azzera il valore attuale dei flussi (bisezione, robusta)
function xirr(flows) {
  const t0 = new Date(flows[0][0]);
  const npv = r => flows.reduce((s, [d, v]) => s + v / Math.pow(1 + r, (new Date(d) - t0) / (365.25 * DAY)), 0);
  let lo = -0.99, hi = 10;
  if (npv(lo) * npv(hi) > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (npv(lo) * npv(mid) <= 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

function computeAnalysis(cfg, history, range) {
  // Solo chiusure: valori serali di history.json fino all'ultima data che ha anche la chiusura dell'indice
  const lastBench = benchData?.prices?.length ? benchData.prices[benchData.prices.length - 1][0] : null;
  const all = history.items.filter(i => i.d >= cfg.start && (!lastBench || i.d <= lastBench)).map(i => ({ d: i.d, v: i.v }));
  if (!all.length) return null;
  // Periodo scelto (1D…MAX): il primo punto è la chiusura di partenza del periodo, come un investimento fatto quel giorno
  const points = rangeFilter(all, range);
  const moves = (cfg.movimenti || []).map(([d, a]) => ({ d, a: Number(a) })).filter(m => m.d > points[0].d && m.d <= points[points.length - 1].d);
  const flowOn = d => moves.filter(m => m.d === d).reduce((t, m) => t + m.a, 0);

  const start = points[0];
  const pStart = benchPrice(start.d, false);
  let twr = 1, units = pStart ? start.v / pStart : 0;
  const series = [{ d: start.d, twr: 0, bench: 0 }];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1], cur = points[i];
    // Movimenti tra le due chiusure: entrano nel valore di "cur", quindi vanno tolti dal rendimento
    const f = moves.filter(m => m.d > prev.d && m.d <= cur.d).reduce((t, m) => t + m.a, 0);
    if (prev.v > 0) twr *= (cur.v - f) / prev.v;
    const pNow = benchPrice(cur.d, false);
    series.push({ d: cur.d, twr: twr - 1, bench: pStart && pNow ? pNow / pStart - 1 : null });
  }
  // Indice: compra/vende quote VWCE con ogni movimento nella sua data
  const moveRows = moves.map(m => {
    const p = benchPrice(m.d, true);
    const u = p ? m.a / p : 0;
    units += u;
    return { ...m, units: u, price: p };
  });
  const last = points[points.length - 1];
  const pLast = benchPrice(last.d, false);
  const benchValue = pLast ? units * pLast : null;
  const invested = start.v + moves.reduce((t, m) => t + m.a, 0);
  const flows = [[start.d, -start.v], ...moves.map(m => [m.d, -m.a])];
  const days = daysBetween(start.d, last.d);
  // Valore "neutro": partenza e movimenti cresciuti tutti allo stesso tasso costante del TWR del periodo.
  // Il valore reale equivale a farli crescere all'IRR, quindi la differenza è il guadagno/costo del tempismo.
  const grow = d => (days > 0 ? Math.pow(twr, daysBetween(d, last.d) / days) : 1);
  const neutral = start.v * twr + moves.reduce((t, m) => t + m.a * grow(m.d), 0);
  const irr = days >= 30 ? xirr([...flows, [last.d, last.v]]) : null;
  return {
    start, last, days, series, moveRows, invested, benchValue, pStart, pLast, isStart: start.d === all[0].d, firstDay: all[0].d, total: all.length,
    twr: twr - 1, bench: pStart && pLast ? pLast / pStart - 1 : null,
    // L'IRR ha senso solo dopo qualche settimana: prima il tasso annuo esplode su piccole variazioni
    irr,
    benchIrr: days >= 30 && benchValue ? xirr([...flows, [last.d, benchValue]]) : null,
    // Investor gap: IRR − TWR, entrambi annui sullo stesso periodo (zero se non ci sono movimenti)
    gap: irr != null && days > 0 ? irr - (Math.pow(twr, 365.25 / days) - 1) : null,
    timing: last.v - neutral,
    hasMoves: moves.length > 0
  };
}

async function renderAnalysis() {
  try {
    [analysisData, historyData] = await Promise.all([
      fetch('analisi.json', { cache: 'no-store' }).then(r => r.json()),
      historyData ? historyData : fetch('history.json', { cache: 'no-store' }).then(r => (r.ok ? r.json() : { items: [] }))
    ]);
  } catch {
    document.getElementById('an-verdict').textContent = 'analisi.json o history.json non disponibili.';
    return;
  }
  renderAnalysisView();
}

// Riquadri, verdetto, movimenti e grafico dell'Analisi sul periodo scelto con i pulsanti (1D…MAX)
function renderAnalysisView() {
  if (!analysisData || !historyData) return;
  document.querySelectorAll('#an-filters .filter-btn').forEach(b => b.classList.toggle('active', b.dataset.range === anRange));
  const r = computeAnalysis(analysisData, historyData, anRange);
  const name = benchData?.name || 'FTSE All-World';
  const txt = (id, t, v) => { const el = document.getElementById(id); el.textContent = t; el.className = el.className.replace(/\b(positive|negative)\b/g, '').trim() + (v != null ? ' ' + signClass(v) : ''); };
  if (!r) {
    document.getElementById('an-verdict').textContent = `Analisi dal ${fmtD(analysisData.start)}: nessun valore ancora disponibile.`;
    return;
  }
  // Sotto un anno mostra il rendimento del periodo; da un anno in su l'annualizzato
  const yearly = r.days >= 365;
  const ann = cum => (cum == null ? null : yearly ? Math.pow(1 + cum, 365.25 / r.days) - 1 : cum);
  const per = yearly ? " l'anno" : ' nel periodo';
  const twr = ann(r.twr), bench = ann(r.bench);
  const diff = r.benchValue != null ? r.last.v - r.benchValue : null;

  txt('an-twr', fmtP(twr), twr);
  const span = `${anRange}: dal ${fmtD(r.start.d)} alla chiusura del ${fmtD(r.last.d)} (${r.days} ${r.days === 1 ? 'giorno' : 'giorni'})`;
  const irrFrom = new Date(new Date(r.firstDay).getTime() + 30 * DAY).toISOString().slice(0, 10);
  txt('an-twr-sub', `${yearly ? 'Annualizzato' : 'Cumulato, non annualizzato'} · ${span} · All-World ${bench == null ? 'n.d.' : fmtP(bench)}`);
  txt('an-irr', r.irr == null ? '—' : fmtP(r.irr), r.irr);
  txt('an-irr-sub', r.irr != null
    ? `Tasso annuo · ${span} · All-World ${r.benchIrr == null ? 'n.d.' : fmtP(r.benchIrr)}`
    : daysBetween(r.firstDay, r.last.d) >= 30
      ? `Periodo ${anRange} troppo breve per un tasso annuo (servono almeno 30 giorni): scegli un periodo più lungo`
      : `Tasso annuo: visibile dal ${fmtD(irrFrom)} (servono 30 giorni di storico)`);
  const signed = (v, f) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${f(Math.abs(v))}`;
  const timing = r.hasMoves ? r.timing : 0;
  const gapMsg = !r.hasMoves ? 'nessun movimento nel periodo, quindi nullo per definizione'
    : r.gap == null ? `% annua visibile con almeno 30 giorni di periodo`
    : r.gap < -0.005 ? 'il tempismo dei movimenti ti costa' : r.gap > 0.005 ? 'il tempismo dei movimenti ti aiuta' : 'neutro, i movimenti non pesano';
  txt('an-gap', r.gap == null ? (r.hasMoves ? '—' : fmtP(0)) : `${signed(r.gap, fmtP)} l'anno`, r.hasMoves ? r.gap : null);
  txt('an-gap-sub', `IRR − TWR annuo: ${gapMsg} · Effetto timing ${signed(timing, fmtE)} · ${span}`);
  txt('an-bench', r.benchValue == null ? 'n.d.' : fmtE(r.benchValue));
  txt('an-bench-sub', `Stessi soldi (${fmtE(r.invested)}) nelle stesse date in ${name}, ${span}`);
  txt('an-diff', diff == null ? 'n.d.' : `${diff >= 0 ? '+' : '−'}${fmtE(Math.abs(diff))}`, diff);
  txt('an-diff-sub', diff == null ? '' : `Tu ${fmtE(r.last.v)} vs All-World ${fmtE(r.benchValue)} · ${span}`);

  const card = document.getElementById('an-verdict-card');
  const title = document.getElementById('an-verdict-title');
  const el = document.getElementById('an-verdict');
  if (r.total < 2) {
    title.textContent = 'Analisi appena iniziata';
    card.className = 'card verdict-card';
    el.innerHTML = `Partenza il <strong>${fmtD(r.start.d)}</strong> con <strong>${fmtE(r.start.v)}</strong> (valore del portafoglio, liquidità inclusa). ` +
      `Da qui, a ogni chiusura serale, confrontiamo il tuo portafoglio con gli stessi soldi investiti in ${name}. Il primo confronto dopo la prossima chiusura.`;
  } else if (r.series.length < 2) {
    title.textContent = `Nessuna chiusura nel periodo ${anRange}`;
    card.className = 'card verdict-card';
    el.innerHTML = `L'ultima chiusura disponibile è del <strong>${fmtD(r.last.d)}</strong>: scegli un periodo più lungo.`;
  } else {
    const gap = twr - bench;
    const ahead = gap > 0.001, behind = gap < -0.001;
    title.textContent = (ahead ? '✅ Stai battendo l\'All-World' : behind ? '⚠️ Stai facendo peggio dell\'All-World' : '➖ In linea con l\'All-World') + ` (${anRange})`;
    card.className = 'card verdict-card ' + (ahead ? 'positive' : behind ? 'negative' : '');
    el.innerHTML = `Dal <strong>${fmtD(r.start.d)}</strong> alla chiusura del <strong>${fmtD(r.last.d)}</strong> (${r.days} giorni) i tuoi investimenti hanno reso <strong>${fmtP(twr)}</strong>${per}, ` +
      `l'All-World <strong>${fmtP(bench)}</strong>. Con gli stessi soldi (${fmtE(r.invested)}) in ${name} avresti <strong>${fmtE(r.benchValue)}</strong> invece di <strong>${fmtE(r.last.v)}</strong>: ` +
      `<strong>${diff >= 0 ? '+' : '−'}${fmtE(Math.abs(diff))}</strong> per te.`;
  }

  const tbody = document.querySelector('#tableMovements tbody');
  tbody.innerHTML = '';
  const rows = [{ d: r.start.d, a: r.start.v, units: r.pStart ? r.start.v / r.pStart : 0, start: true }, ...r.moveRows];
  for (const m of rows) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${fmtD(m.d)}${m.start ? `<div class="muted">${r.isStart ? 'partenza' : 'inizio periodo ' + anRange}</div>` : ''}</td>`
      + `<td class="${m.start ? '' : signClass(m.a)}">${m.start ? '' : m.a >= 0 ? '+' : '−'}${fmtE(Math.abs(m.a))}</td>`
      + `<td>${m.units.toLocaleString('it-IT', { maximumFractionDigits: 4 })}</td>`;
    tbody.appendChild(tr);
  }
  document.getElementById('an-note').textContent =
    `Valore: portafoglio di holdings.json (titoli + liquidità) alla chiusura di ogni seduta, indice alla stessa chiusura (niente valori live). ` +
    `Movimenti: solo soldi che entrano (+) o escono (−) dai conti, registrati in analisi.json come ["AAAA-MM-GG", importo]. ` +
    `Compravendite, dividendi, tasse e commissioni non sono movimenti: fanno parte del rendimento. ` +
    `TWR = rendimento degli investimenti senza l'effetto dei movimenti; IRR = rendimento annuo dei soldi, tenendo conto di quando sono entrati. ` +
    `Investor gap = IRR − TWR annuo; effetto timing = valore reale − valore se tutti i soldi fossero cresciuti al tasso costante del TWR.`;

  analysisCache = { r, name };
  renderAnalysisChart();
}

// Grafico TWR cumulato nel periodo scelto: entrambe le linee partono da 0% all'inizio del periodo
let anRange = 'YTD';
let analysisCache = null;

function renderAnalysisChart() {
  if (!analysisCache) return;
  const { r, name } = analysisCache;
  const pts = r.series;
  const pct = v => (v == null ? null : v * 100);
  const you = pts.map(x => pct(x.twr));
  const idx = pts.map(x => pct(x.bench));
  const chgEl = document.getElementById('an-chg');
  if (pts.length > 1) {
    const y = you[you.length - 1], b = idx[idx.length - 1];
    const f = v => `${v >= 0 ? '+' : ''}${v.toFixed(2).replace('.', ',')}%`;
    chgEl.textContent = `Tu ${f(y)} · All-World ${b == null ? 'n.d.' : f(b)}`;
    chgEl.className = 'hist-chg ' + signClass(b == null ? y : y - b);
  } else {
    chgEl.textContent = '';
  }

  chartAnalysis?.destroy();
  chartAnalysis = new Chart(document.getElementById('chartAnalysis'), {
    type: 'line',
    data: {
      labels: pts.map(x => fmtD(x.d).slice(0, 5)),
      datasets: [
        { label: 'Tu (TWR)', data: you, borderColor: '#4f8cff', backgroundColor: '#4f8cff', borderWidth: 2, pointRadius: pts.length > 40 ? 0 : 3, tension: 0.2 },
        { label: name, data: idx, borderColor: '#f59e0b', backgroundColor: '#f59e0b', borderWidth: 2, pointRadius: pts.length > 40 ? 0 : 3, tension: 0.2 }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { color: '#e7eaf0' } }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${c.parsed.y.toFixed(2).replace('.', ',')}%` } } },
      scales: { y: { ticks: { color: '#9aa4b2', callback: v => v + '%' }, grid: { color: '#243046' } }, x: { ticks: { color: '#9aa4b2', maxTicksLimit: 10 }, grid: { display: false } } }
    }
  });
}

function initAnalysisFilters() {
  document.querySelectorAll('#an-filters .filter-btn').forEach(b => b.addEventListener('click', () => {
    anRange = b.dataset.range;
    renderAnalysisView();
  }));
}

// ---- Annate congelate (vintages.json + valori serali in history.json "go") ----
// GOaa = portafoglio congelato all'ultima chiusura dell'anno aa: stesse quantità, prezzi Yahoo, liquidità fissa, niente dividendi.
// L'anno dopo si confronta con il portafoglio reale (TWR, movimenti di analisi.json esclusi) e con l'All-World.
let vintagesData = null;
let vtSelected = null;
let chartVintage;

function computeVintage(name, v) {
  // Solo i valori serali calcolati dalla GitHub Action con i prezzi Yahoo, fino all'ultima chiusura dell'indice
  const lastBench = benchData?.prices?.length ? benchData.prices[benchData.prices.length - 1][0] : null;
  const pts = (historyData?.items || []).filter(i => i.d >= v.date && (!lastBench || i.d <= lastBench) && i.go?.[name] != null).map(i => ({ d: i.d, real: i.v, frozen: i.go[name] }));
  if (!pts.length) return null;
  const moves = (analysisData?.movimenti || []).map(([d, a]) => ({ d, a: Number(a) }));
  const p0 = benchPrice(pts[0].d, false);
  let twr = 1;
  const series = [{ d: pts[0].d, real: 0, frozen: 0, bench: 0 }];
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1], cur = pts[i];
    const f = moves.filter(m => m.d > prev.d && m.d <= cur.d).reduce((t, m) => t + m.a, 0);
    if (prev.real > 0) twr *= (cur.real - f) / prev.real;
    const p = benchPrice(cur.d, false);
    series.push({ d: cur.d, real: twr - 1, frozen: cur.frozen / pts[0].frozen - 1, bench: p0 && p ? p / p0 - 1 : null });
  }
  return { name, date: v.date, start: pts[0], last: series[series.length - 1], series };
}

async function renderVintages() {
  const title = document.getElementById('vt-title');
  const el = document.getElementById('vt-verdict');
  const card = document.getElementById('vt-card');
  try {
    vintagesData ??= await fetch('vintages.json', { cache: 'no-store' }).then(r => (r.ok ? r.json() : {}));
  } catch { vintagesData = {}; }
  const names = Object.keys(vintagesData).sort();
  const filters = document.getElementById('vt-filters');
  if (!names.length) {
    const yy = localToday().slice(2, 4);
    el.innerHTML = `Nessuna annata ancora. <strong>GO${yy}</strong> verrà creata automaticamente all'ultima chiusura del 20${yy} (o a mano con <code>python scripts/snapshot_history.py --freeze</code>). Dal giorno dopo vedrai qui se le tue operazioni battono il portafoglio fermo.`;
    filters.innerHTML = '';
    document.getElementById('vt-chart-wrap').hidden = true;
    return;
  }
  if (!vtSelected || !names.includes(vtSelected)) vtSelected = names[names.length - 1];
  filters.innerHTML = names.map(n => `<button class="filter-btn${n === vtSelected ? ' active' : ''}" data-vintage="${n}">${n}</button>`).join('');
  filters.querySelectorAll('.filter-btn').forEach(b => b.addEventListener('click', () => { vtSelected = b.dataset.vintage; renderVintages(); }));

  const r = computeVintage(vtSelected, vintagesData[vtSelected]);
  const opsYear = Number(vintagesData[vtSelected].date.slice(0, 4)) + 1;
  // Titoli dell'annata senza prezzo Yahoo recente (delisting, fusione, ticker da verificare): valgono l'ultimo prezzo noto
  const vh = vintagesData[vtSelected].holdings || [];
  const stale = Object.entries(vintagesData[vtSelected].stale || {})
    .map(([t, d]) => `${vh.find(h => h.ticker === t)?.name || t} (dal ${fmtD(d)})`);
  const staleNote = stale.length ? `<br><span class="muted">⚠️ Senza prezzo Yahoo, valore fermo all'ultimo prezzo noto: ${stale.join(', ')}.</span>` : '';
  if (!r || r.series.length < 2) {
    title.textContent = `${vtSelected}: le tue operazioni vs stare fermo`;
    card.className = 'card verdict-card';
    el.innerHTML = `${vtSelected} congelato il <strong>${fmtD(vintagesData[vtSelected].date)}</strong>` + (r ? ` con <strong>${fmtE(r.start.frozen)}</strong>` : '') + `. I primi confronti dalla prossima chiusura.` + staleNote;
    document.getElementById('vt-chart-wrap').hidden = true;
    return;
  }
  const gap = r.last.real - r.last.frozen;            // punti di rendimento aggiunti dalle tue operazioni
  const euros = gap * r.start.frozen;                 // in euro, sul valore di partenza
  const good = gap > 0.001, bad = gap < -0.001;
  title.textContent = good ? `✅ ${opsYear}: le tue operazioni hanno aggiunto valore` : bad ? `⚠️ ${opsYear}: stare fermo con ${vtSelected} avrebbe reso di più` : `➖ ${opsYear}: le tue operazioni sono in linea con ${vtSelected}`;
  card.className = 'card verdict-card ' + (good ? 'positive' : bad ? 'negative' : '');
  const f = x => `${x >= 0 ? '+' : ''}${fmtP(x)}`;
  el.innerHTML = `Dal ${fmtD(r.date)} il portafoglio reale ha reso <strong>${f(r.last.real)}</strong> (TWR), ${vtSelected} fermo <strong>${f(r.last.frozen)}</strong>` +
    (r.last.bench != null ? `, l'All-World <strong>${f(r.last.bench)}</strong>` : '') + `. ` +
    `Le tue operazioni valgono <strong>${gap >= 0 ? '+' : '−'}${fmtE(Math.abs(euros))}</strong> (${gap >= 0 ? '+' : '−'}${(Math.abs(gap) * 100).toFixed(2).replace('.', ',')} punti) rispetto a non toccare nulla.` + staleNote;

  document.getElementById('vt-chart-wrap').hidden = false;
  chartVintage?.destroy();
  chartVintage = new Chart(document.getElementById('chartVintage'), {
    type: 'line',
    data: {
      labels: r.series.map(x => fmtD(x.d).slice(0, 5)),
      datasets: [
        { label: 'Reale (TWR)', data: r.series.map(x => x.real * 100), borderColor: '#4f8cff', backgroundColor: '#4f8cff', borderWidth: 2, pointRadius: r.series.length > 40 ? 0 : 3, tension: 0.2 },
        { label: `${vtSelected} fermo`, data: r.series.map(x => x.frozen * 100), borderColor: '#4ade80', backgroundColor: '#4ade80', borderWidth: 2, borderDash: [6, 4], pointRadius: r.series.length > 40 ? 0 : 3, tension: 0.2 },
        { label: benchData?.name || 'All-World', data: r.series.map(x => (x.bench == null ? null : x.bench * 100)), borderColor: '#f59e0b', backgroundColor: '#f59e0b', borderWidth: 2, pointRadius: r.series.length > 40 ? 0 : 3, tension: 0.2 }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { color: '#e7eaf0' } }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${c.parsed.y.toFixed(2).replace('.', ',')}%` } } },
      scales: { y: { ticks: { color: '#9aa4b2', callback: v => v + '%' }, grid: { color: '#243046' } }, x: { ticks: { color: '#9aa4b2', maxTicksLimit: 10 }, grid: { display: false } } }
    }
  });
}

// ---- Dividendi incassati per anno (dividendi_storici.json) + stima prossimi 12 mesi ----
let divEstimate = null; // dividendi netti stimati prossimi 12 mesi (portafoglio intero)
let divHistory = null;  // { updated, years: { "2024": 1184.79, ... } }

function renderDividendYears(hist) {
  const byYear = new Map(Object.entries(hist?.years || {}).map(([y, v]) => [y, Number(v)]));
  const years = [...byYear.keys()].filter(y => byYear.get(y) > 0).sort();
  // L'anno in corso è parziale finché non è finito
  const partial = years.includes(localToday().slice(0, 4)) ? localToday().slice(0, 4) : null;
  const labels = years.map(y => (y === partial ? `${y} (in corso)` : y));
  const values = years.map(y => byYear.get(y));
  const colors = years.map(y => (y === partial ? 'rgba(54,162,235,0.45)' : 'rgba(54,162,235,0.85)'));
  if (divEstimate != null) {
    labels.push('Prossimi 12 mesi (stima)');
    values.push(divEstimate);
    colors.push('rgba(74,222,128,0.6)');
  }

  const growth = [];
  for (let i = 1; i < years.length; i++) {
    const prev = byYear.get(years[i - 1]), cur = byYear.get(years[i]);
    if (prev) growth.push(`${years[i]}${years[i] === partial ? ' (parziale)' : ''}: ${cur >= prev ? '+' : ''}${fmtP(cur / prev - 1)}`);
  }
  document.getElementById('divyears-note').textContent =
    `Dividendi netti incassati per anno (dividendi_storici.json` + (hist?.updated ? `, aggiornato il ${fmtD(hist.updated)}` : '') + ').' +
    (growth.length ? ` Crescita sull'anno precedente: ${growth.join(' · ')}.` : '') +
    (divEstimate != null ? ` La barra verde è la stima netta dei prossimi 12 mesi (tabella sotto), sul portafoglio attuale.` : '');

  chartDivYears?.destroy();
  chartDivYears = new Chart(document.getElementById('chartDivYears'), {
    type: 'bar',
    data: { labels, datasets: [{ label: 'Dividendi', data: values, backgroundColor: colors, borderRadius: 6 }] },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => fmtE(c.parsed.y) } } },
      scales: { y: { ticks: { color: '#9aa4b2', callback: v => fmtE(v) }, grid: { color: '#243046' } }, x: { ticks: { color: '#e7eaf0' }, grid: { display: false } } }
    }
  });
}


function initChartFilters() {
  document.querySelectorAll('.chart-filters').forEach(container => {
    const chartType = container.dataset.chart;
    container.querySelectorAll('.filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        container.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentFilters[chartType] = btn.dataset.range;
        if (chartType === 'value') renderValueChart(fullPerfData);
        else if (chartType === 'perf') renderPerfChart(fullPerfData);
        else if (chartType === 'dividends') renderDividendsChart(fullPerfData);
      });
    });
  });
}
function renderContribChart(grouped){
  chartContrib?.destroy();
  chartContrib=new Chart(document.getElementById('chartContrib'),{type:'bar',data:{labels:grouped.map(x=>x[0]),datasets:[
    {label:'Contribuzioni mese (somma)',data:grouped.map(x=>x[1])}
  ]},options:{responsive:true,scales:{x:{display:false}}}});
}

function renderSnapshotsTable(perf){
  const tbody=document.querySelector('#tableSnapshots tbody'); tbody.innerHTML='';
  // Filter out yearly summary rows (period length = 4 like "2023", "2024")
  const monthlyOnly = perf.filter(x => !x.period || x.period.length !== 4);
  for(const r of monthlyOnly.slice(-12).reverse()){
    const tr=document.createElement('tr');
    tr.innerHTML=`<td>${r.date}</td><td>${fmtE(r.contrib_cum)}</td><td>${fmtE(r.dividends_net)}</td><td>${fmtE(r.cap_gains_net)}</td><td>${fmtE(r.market_value_gross)}</td><td>${fmtE(r.perf_eur)}</td><td>${fmtP(r.perf_pct)}</td>`;
    tbody.appendChild(tr);
  }
}
function renderPerfTable(perf){
  const tbody=document.querySelector('#tablePerf tbody'); tbody.innerHTML='';
  for(const r of perf){
    const tr=document.createElement('tr');
    tr.innerHTML=`<td>${r.period||r.date}</td><td>${fmtE(r.contrib_cum)}</td><td>${fmtE(r.dividends_net)}</td><td>${fmtE(r.cap_gains_net)}</td><td>${fmtE(r.realized_cum_net)}</td><td>${fmtP(r.realized_pct)}</td><td>${fmtE(r.invested_cum)}</td><td>${fmtE(r.market_value_gross)}</td><td>${fmtE(r.perf_eur)}</td><td>${fmtP(r.perf_pct)}</td>`;
    tbody.appendChild(tr);
  }
}
function renderInvestorsTable(investors,totals,totalFund){
  const tbody=document.querySelector('#tableInvestors tbody'); tbody.innerHTML='';
  const sorted=[...investors].sort((a,b)=>(totals.get(b.id)||0)-(totals.get(a.id)||0));
  for(const inv of sorted){
    const t=totals.get(inv.id)||0;
    const pct=Number(inv.ownership_pct||0);
    const tr=document.createElement('tr');
    tr.innerHTML=`<td>${inv.name}</td><td>${fmtE(t)}</td><td>${fmtP(pct)}</td>`;
    tbody.appendChild(tr);
  }
}

function renderAll(data){
  const perf=perfDerived(data.market_snapshots);
  if(perf.length){
    const last=perf[perf.length-1];
    document.getElementById('kpi-market').textContent=fmtE(last.market_value_gross);
    document.getElementById('kpi-contrib').textContent=fmtE(last.contrib_cum);
    document.getElementById('kpi-perf').textContent=fmtE(last.perf_eur);
    document.getElementById('kpi-perf-pct').textContent=fmtP(last.perf_pct);
    document.getElementById('kpi-realized').textContent=fmtE(last.realized_cum_net);
    // Performance tooltip calculation
    const A = Number(last.contrib_cum || 0);
    const G = Number(last.market_value_gross || 0);
    const H = G - A;
    document.getElementById('kpi-perf-tooltip').innerHTML = `
      <div class="kpi-tooltip-title">Calcolo Performance %</div>
      <div class="kpi-tooltip-row"><span>G (Valore Mercato):</span><span>${fmtE(G)}</span></div>
      <div class="kpi-tooltip-row"><span>A (Contribuzioni CUM):</span><span>${fmtE(A)}</span></div>
      <div class="kpi-tooltip-row"><span>H = G - A:</span><span>${fmtE(H)}</span></div>
      <div class="kpi-tooltip-row total"><span>I = H / A:</span><span>${fmtP(A ? H/A : 0)}</span></div>
    `;
    // Calculate totals for tooltip - solo dati mensili, escludi resoconti annuali
    const monthlySnapshots = data.market_snapshots.filter(s => !s.period || s.period.length !== 4);
    const totalDiv = monthlySnapshots.reduce((sum, s) => sum + Number(s.dividends_net || 0), 0);
    const totalCG = monthlySnapshots.reduce((sum, s) => sum + Number(s.cap_gains_net || 0), 0);
    document.getElementById('kpi-realized-tooltip').innerHTML = `
      <div class="kpi-tooltip-title">Dettaglio Ricavi Realizzati</div>
      <div class="kpi-tooltip-row"><span>Dividendi Netto:</span><span>${fmtE(totalDiv)}</span></div>
      <div class="kpi-tooltip-row"><span>Plusvalenze Netto:</span><span>${fmtE(totalCG)}</span></div>
      <div class="kpi-tooltip-row total"><span>Totale CUM:</span><span>${fmtE(totalDiv + totalCG)}</span></div>
      <div class="kpi-tooltip-note">Somma mensile di dividendi e plusvalenze (esclusi resoconti annuali)</div>
    `;
    renderCharts(perf);
    renderSnapshotsTable(perf);
    renderPerfTable(perf);
  }
  const grouped=groupContrib(data.transactions);
  renderContribChart(grouped);
  const {totals,totalFund}=investorTotals(data.investors,data.transactions);
  renderInvestorsTable(data.investors,totals,totalFund);
}

(async function(){
  initTabs();
  const base=await fetch('data.json').then(r=>r.json());
  const getData=(reset=false)=> mergeData(base, reset?{transactions:[],market_snapshots:[]}:loadOverrides());
  const data=getData();
  // Live + Portafoglio: contrib_cum dall'ultimo snapshot
  const perf = perfDerived(data.market_snapshots);
  const contribCum = perf.length ? perf[perf.length-1].contrib_cum : 0;

  let loaded = false, loading = null;
  const refresh = () => { loaded = true; return (loading = refreshPortfolio(contribCum)); };
  document.getElementById('refresh-live-btn')?.addEventListener('click', refresh);
  document.getElementById('refresh-pf-btn')?.addEventListener('click', refresh);
  initHistoryFilters();

  if (isPrivateView()) {
    // mb.html: Portafoglio (aperto all'avvio), Dividendi, Analisi (tu vs FTSE All-World)
    initPositionsMode();
    initAnalysisFilters();
    benchData = await fetch('benchmark.json', { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).catch(() => null);
    refresh();
    document.querySelectorAll('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab === 'dividends') (loading || refresh()).then(renderDividends);
        if (btn.dataset.tab === 'analysis') (loading || refresh()).then(renderAnalysis).then(renderVintages);
      });
    });
    return;
  }

  // index.html (pubblica): Dashboard, Live, Portafoglio (quota fondo), Investitori, Performance
  initChartFilters();
  renderAll(data);
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab === 'live' || (btn.dataset.tab === 'portfolio' && !loaded)) refresh();
    });
  });
})();
