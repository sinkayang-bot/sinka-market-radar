import { HOUR, analyze, candlesFromRows, tradePlan } from './strategy.mjs';
import { MAIN, history, instruments, quoteFromRow, quoteStream, scanPool, tickerSnapshot } from './market.mjs';

const el = id => document.getElementById(id);
const quotes = new Map();
const cacheKey = 'sinka-market-analysis-v1';
const analyses = new Map();
let cachedAnalyses = new Map();
try {
  cachedAnalyses = new Map(JSON.parse(localStorage.getItem(cacheKey) || '[]'));
} catch {
  // Scanning also works when browser storage is unavailable.
}
const universe = new Map();
const buttons = new Map();
let selected = MAIN[0];
let ranks = [];
let activeScan = false;
let hasScanned = false;
let processed = 0;
let failed = 0;
let total = 0;
let lastSnapshot = 0;
let scannedHour = 0;
let streamOnline = false;
let lastScanError = '';
let resultsSignature = '';
let retryTimer;
const smallFormat = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 10 });
const coin = id => id.replace(/-USDT-SWAP$/, '');
const fmt = num => Number.isFinite(num) ? smallFormat.format(num) : '—';
const pct = num => num == null ? '—' : (num * 100).toFixed(1) + '%';
const direction = value => value === 1 ? '做多' : value === -1 ? '做空' : '觀望';
const color = value => value > 0 ? 'up' : value < 0 ? 'down' : '';
const time = value => value ? new Date(value).toLocaleString('zh-TW', {
  timeZone: 'Asia/Taipei', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
}) : '—';

function choose(id) {
  selected = id;
  render();
  syncStream();
  el('plan').scrollIntoView({ behavior: 'smooth', block: 'start' });
  el('plan-title').focus({ preventScroll: true });
}

for (const id of MAIN) {
  const button = document.createElement('button');
  button.className = 'coin';
  button.type = 'button';
  button.innerHTML = '<strong></strong><span class="price"></span><span class="change"></span><span class="signal"></span>';
  button.firstElementChild.textContent = coin(id);
  button.addEventListener('click', () => choose(id));
  el('majors').append(button);
  buttons.set(id, button);
}

function paintSelection(button, id) {
  button.setAttribute('aria-pressed', String(selected === id));
}

function render() {
  const now = Date.now();
  const online = streamOnline || now - lastSnapshot < 16000;
  el('connection').textContent = streamOnline ? '即時串流' : online ? '即時輪詢 · 5 秒' : '行情連線中';
  el('indicator').classList.toggle('online', online);
  for (const [id, button] of buttons) {
    const quote = quotes.get(id);
    const data = analyses.get(id);
    const [, priceField, changeField, signalField] = button.children;
    const change = quote?.open > 0 ? quote.last / quote.open - 1 : null;
    priceField.textContent = fmt(quote?.last);
    const stale = quote && now - quote.ts > 60000;
    changeField.className = 'change ' + (stale ? '' : color(change));
    changeField.textContent = stale ? '報價延遲' : (change > 0 ? '+' : '') + pct(change);
    signalField.className = 'signal ' + color(data?.direction);
    signalField.textContent = data ? direction(data.direction) + ' · ' + pct(data.winRate) : '待分析';
    paintSelection(button, id);
  }

  const progress = el('progress');
  progress.hidden = !activeScan || total === 0;
  progress.max = Math.max(total, 1);
  progress.value = processed;
  el('scan').disabled = activeScan;
  const scanInfo = total ? '已分析 ' + (processed - failed) + ' / ' + total + ' 支' : '正在取得合約清單…';
  const scanStatus = lastScanError || (activeScan ? scanInfo + ' · 掃描中' : scanInfo);
  el('coverage').textContent = scanStatus + (failed ? ' · ' + failed + ' 支無可用資料' : '');

  const visible = ranks.filter(id => !tradePlan(analyses.get(id), quotes.get(id), now).reason).slice(0, 5);
  const signature = JSON.stringify([visible, visible.map(id => analyses.get(id)?.ts), selected, activeScan, hasScanned]);
  if (signature !== resultsSignature) {
    resultsSignature = signature;
    el('results').replaceChildren();
    if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = activeScan ? '正在評估各合約…' : '目前沒有符合條件的合約';
      el('results').append(empty);
    }
    for (const id of visible) {
      const data = analyses.get(id);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'result';
      row.innerHTML = '<strong></strong><span></span><span></span>';
      row.children[0].textContent = coin(id);
      row.children[1].textContent = direction(data.direction);
      row.children[1].className = color(data.direction);
      row.children[2].textContent = pct(data.winRate);
      const sample = document.createElement('small');
      sample.textContent = data.wins + '/' + data.sample + ' 筆';
      row.children[2].append(sample);
      row.addEventListener('click', () => choose(id));
      paintSelection(row, id);
      el('results').append(row);
    }
  }

  const data = analyses.get(selected);
  const quote = quotes.get(selected);
  const plan = tradePlan(data, quote, now);
  const { levels } = plan;
  const levelValues = [['參考進場', levels?.entry], ['止盈', levels?.target], ['止損', levels?.stop]];
  el('detail').innerHTML = `
    <div class="plan-symbol"><strong></strong><b class="${color(data?.direction)}">${direction(data?.direction)}</b></div>
    <p class="plan-status">${plan.reason || '現價在進場區內 · 最長觀察 6 小時'}</p>
    <dl class="levels">${levelValues.map(([label, number]) => `<div><dt>${label}</dt><dd>${fmt(number)}</dd></div>`).join('')}</dl>
    <div class="metrics small">
      歷史勝率 ${pct(data?.winRate)} · ${data?.sample ? data.wins + ' / ' + data.sample + ' 筆獲利' : '待累積樣本'}
      <br>平均淨報酬 ${data?.expectedR == null ? '—' : data.expectedR.toFixed(2) + ' R'} · 報價 ${time(quote?.ts)}
    </div>`;
  el('detail').querySelector('strong').textContent = coin(selected) + ' / USDT';
}

let pendingPaint = false;
function scheduleRender() {
  if (pendingPaint) return;
  pendingPaint = true;
  setTimeout(() => {
    pendingPaint = false;
    render();
  }, 400);
}

function updateQuote(id, quote) {
  if (quote.last > 0 && Number.isFinite(quote.ts) && quote.ts >= (quotes.get(id)?.ts ?? 0)) {
    quotes.set(id, quote);
  }
}

async function refreshQuotes() {
  try {
    const rows = await tickerSnapshot();
    for (const row of rows) updateQuote(row.instId, quoteFromRow(row));
    lastSnapshot = Date.now();
  } catch {
    // Existing quotes age out when both feeds are unavailable.
  }
  scheduleRender();
}

const syncStream = quoteStream(
  () => [...new Set([...MAIN, ...ranks.slice(0, 20), selected])],
  (id, quote) => { updateQuote(id, quote); scheduleRender(); },
  online => { streamOnline = online; scheduleRender(); }
);

async function scan() {
  if (activeScan) return;
  clearTimeout(retryTimer);
  activeScan = true;
  const scanHour = Math.floor(Date.now() / HOUR);
  processed = failed = total = 0;
  lastScanError = '';
  render();
  try {
    const markets = await instruments();
    if (!markets.length) throw new Error('empty market');
    universe.clear();
    markets.forEach(row => universe.set(row.instId, row));
    await refreshQuotes();
    const ordered = [...new Set([...MAIN, ...universe.keys()])].filter(id => universe.has(id));
    total = ordered.length;
    const next = new Map();
    const uncached = ordered.filter(id => {
      const data = cachedAnalyses.get(id);
      if (data?.ts !== (scanHour - 1) * HOUR ||
          data.tick !== Number(universe.get(id).tickSz)) return true;
      next.set(id, data);
      analyses.set(id, data);
      processed++;
      return false;
    });
    render();
    await scanPool(uncached, async id => {
      try {
        const candles = candlesFromRows(await history(id));
        const data = analyze(candles, Number(universe.get(id).tickSz));
        if (!data) throw new Error('insufficient history');
        next.set(id, data);
        analyses.set(id, data);
      } catch {
        failed++;
      } finally {
        processed++;
        scheduleRender();
      }
    });
    cachedAnalyses = next;
    try {
      localStorage.setItem(cacheKey, JSON.stringify([...next]));
    } catch {
      // Keep the in-memory cache even if saving fails.
    }
    analyses.clear();
    for (const [id, data] of next) analyses.set(id, data);
    ranks = [...next].filter(([, data]) => data.expectedR > 0)
      .sort((a, b) => b[1].confidenceFloor - a[1].confidenceFloor ||
        b[1].expectedR - a[1].expectedR || b[1].sample - a[1].sample || a[0].localeCompare(b[0]))
      .map(([id]) => id);
    hasScanned = true;
    scannedHour = scanHour;
    syncStream();
  } catch {
    lastScanError = '掃描暫時無法連線，稍後將自動重試';
    retryTimer = setTimeout(scan, 30000);
  } finally {
    activeScan = false;
    render();
  }
}

el('scan').addEventListener('click', scan);
void scan();
async function poll() {
  await refreshQuotes();
  setTimeout(poll, 5000);
}
void poll();
setInterval(() => {
  const hour = Math.floor(Date.now() / HOUR);
  if (hasScanned && scannedHour < hour && Date.now() - hour * HOUR > 20000) void scan();
}, 30000);
