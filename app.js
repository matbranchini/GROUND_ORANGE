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
  const value = sum('value'), cost = sum('cost_eur'), daily = sum('daily');
  const share = Number(cfg.fund_share || 1);
  return { rows, value, cost, gain: value - cost, daily, share, fx, fundValue: value * share, fundDaily: daily * share, liveCount: rows.filter(r => r.live).length };
}

let holdingsCfg = null;
async function loadPortfolio() {
  holdingsCfg ??= await fetch('holdings.json').then(r => r.json());
  const prices = await fetchSheetPrices();
  return computePortfolio(holdingsCfg, prices);
}

const signClass = v => v > 0 ? 'positive' : v < 0 ? 'negative' : '';
const isPrivateView = () => new URLSearchParams(location.search).has('mb');
let chartAccounts;

// ---- Storico giornaliero (history.json, aggiornato ogni sera dalla GitHub Action) ----
let historyData = null;
let histRange = 0; // giorni; 0 = MAX
let histCtx = null;
let chartHist;
const localToday = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD nel fuso locale

async function loadHistory() {
  historyData ??= await fetch('history.json', { cache: 'no-store' })
    .then(r => (r.ok ? r.json() : { items: [] }))
    .catch(() => ({ items: [] }));
}

function renderHistory() {
  if (!histCtx || !historyData) return;
  const { pf, k } = histCtx;
  const today = localToday();
  // Il punto di oggi viene dal calcolo live, così la linea arriva sempre al valore attuale
  const all = historyData.items.filter(i => i.d < today).concat([{ d: today, v: pf.value, c: pf.cost }]);
  const span = daysBetween(all[0].d, today);

  // Mostra solo i periodi per cui c'è abbastanza storico
  document.querySelectorAll('#hist-filters .filter-btn').forEach(b => {
    const r = Number(b.dataset.range);
    b.hidden = r > 0 && span < r;
  });
  if (histRange > 0 && span < histRange) histRange = 0;
  document.querySelectorAll('#hist-filters .filter-btn').forEach(b => b.classList.toggle('active', Number(b.dataset.range) === histRange));

  const pts = histRange > 0 ? all.filter(i => i.d >= addDays(today, -histRange)) : all;
  const first = pts[0], last = pts[pts.length - 1];
  const chg = (last.v - first.v) * k;
  const chgEl = document.getElementById('hist-chg');
  chgEl.textContent = pts.length > 1 ? `${chg >= 0 ? '+' : ''}${fmtE(chg)} (${chg >= 0 ? '+' : ''}${fmtP(first.v ? last.v / first.v - 1 : 0)})` : '';
  chgEl.className = 'hist-chg ' + signClass(chg);
  document.getElementById('hist-note').textContent = pts.length > 1
    ? `Storico giornaliero dal ${fmtD(all[0].d)}, aggiornato ogni sera dopo la chiusura di Wall Street. Linea tratteggiata = valore di carico.`
    : `Storico in costruzione dal ${fmtD(all[0].d)}: il grafico si riempie un punto ogni sera.`;

  const color = chg >= 0 ? '#4ade80' : '#f87171';
  const label = d => (span > 365 ? fmtD(d) : fmtD(d).slice(0, 5));
  chartHist?.destroy();
  chartHist = new Chart(document.getElementById('chartHistory'), {
    type: 'line',
    data: {
      labels: pts.map(i => label(i.d)),
      datasets: [
        { label: 'Valore', data: pts.map(i => i.v * k), borderColor: color, backgroundColor: color + '22', fill: true, tension: 0.2, borderWidth: 2, pointRadius: pts.length > 40 ? 0 : 3 },
        { label: 'Carico', data: pts.map(i => i.c * k), borderColor: '#9aa4b2', borderDash: [5, 4], borderWidth: 1.5, pointRadius: 0, fill: false }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${fmtE(c.parsed.y)}` } } },
      scales: {
        y: { beginAtZero: false, ticks: { color: '#9aa4b2', callback: v => fmtE(v) }, grid: { color: '#243046' } },
        x: { ticks: { color: '#9aa4b2', maxTicksLimit: 8 }, grid: { display: false } }
      }
    }
  });
}

function initHistoryFilters() {
  document.querySelectorAll('#hist-filters .filter-btn').forEach(b => b.addEventListener('click', () => {
    histRange = Number(b.dataset.range);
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
  set('pf-value', fmtE(pf.value * k));
  set('pf-fund', full ? `Quota fondo (${fmtP(pf.share)}): ${fmtE(pf.fundValue)}` : `Quota fondo (${fmtP(pf.share)})`);
  set('pf-cost', fmtE(pf.cost * k));
  set('pf-gain', fmtE(pf.gain * k), pf.gain);
  set('pf-gain-pct', fmtP(pf.cost ? pf.gain / pf.cost : 0), pf.gain);
  set('pf-daily', fmtE(pf.daily * k), pf.daily);
  set('pf-daily-pct', fmtP(pf.value - pf.daily ? pf.daily / (pf.value - pf.daily) : 0), pf.daily);
  document.getElementById('pf-status').textContent =
    `Prezzi live: ${pf.liveCount}/${pf.rows.length} titoli · aggiornato ${new Date().toLocaleString('it-IT')}` +
    (full && pf.liveCount < pf.rows.length ? ' · * = prezzo di riserva (ticker non trovato nel foglio)' : '');

  renderPositionsTable(pf.rows);
  histCtx = { pf, k };
  loadHistory().then(renderHistory);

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
  document.getElementById('kpi-live-total').textContent = 'Caricamento...';
  document.getElementById('pf-value').textContent = 'Caricamento...';
  try {
    const pf = await loadPortfolio();
    lastPf = pf;
    renderPortfolio(pf);
    renderLive(pf, contribCum);
    if (document.getElementById('dividends').classList.contains('active')) renderDividends();
  } catch (e) {
    console.error('Errore portafoglio:', e);
    document.getElementById('kpi-live-total').textContent = 'Dati non disponibili';
    document.getElementById('pf-value').textContent = 'Dati non disponibili';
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
  const txt = (id, t) => document.getElementById(id).textContent = t;
  txt('div-net', fmtE(dv.net));
  txt('div-net-yield', `Rendimento netto ${fmtP(lastPf.value ? dv.net / lastPf.value : 0)} sul valore attuale`);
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
function saveOverrides(o){localStorage.setItem(STORAGE_KEY,JSON.stringify(o));}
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
function fillInvestorSelect(investors){
  /* rimosso - select non più presente */
}
function renderJson(data){/* rimosso */}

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
  renderJson(data);
}

function wireForms(getData){
  /* rimosso - form non più presente */
}

(async function(){
  initTabs();
  initChartFilters();
  initPositionsMode();
  initHistoryFilters();
  const base=await fetch('data.json').then(r=>r.json());
  const getData=(reset=false)=> mergeData(base, reset?{transactions:[],market_snapshots:[]}:loadOverrides());
  const data=getData();
  fillInvestorSelect(data.investors);
  wireForms(getData);
  renderAll(data);
  
  // Dettaglio posizioni visibile solo aprendo il sito con ?mb (es. .../index.html?mb)
  if (isPrivateView()) {
    document.querySelectorAll('.pf-private').forEach(el => el.hidden = false);
  }
  // Live + Portafoglio: contrib_cum dall'ultimo snapshot
  const perf = perfDerived(data.market_snapshots);
  const contribCum = perf.length ? perf[perf.length-1].contrib_cum : 0;
  
  let loaded = false;
  const refresh = () => { loaded = true; return refreshPortfolio(contribCum); };
  document.getElementById('refresh-live-btn')?.addEventListener('click', refresh);
  document.getElementById('refresh-pf-btn')?.addEventListener('click', refresh);
  
  // Carica al primo accesso alle schede Live o Portafoglio
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab === 'live' || (btn.dataset.tab === 'portfolio' && !loaded)) refresh();
      if (btn.dataset.tab === 'dividends') (loaded ? Promise.resolve() : refresh()).then(renderDividends);
    });
  });
})();
