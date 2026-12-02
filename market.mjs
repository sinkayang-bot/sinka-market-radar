export const MAIN = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'].map(coin => coin + '-USDT-SWAP');
const HOSTS = ['https://www.okx.com', 'https://openapi.okx.com'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function marketRequest(path, params) {
  let lastError;
  for (const host of HOSTS) {
    try {
      const response = await fetch(host + '/api/v5/' + path + '?' + new URLSearchParams(params),
        { signal: AbortSignal.timeout(10000), cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const body = await response.json();
      if (body.code !== '0' || !Array.isArray(body.data)) throw new Error(body.msg || body.code);
      return body.data;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export async function instruments() {
  const rows = await marketRequest('public/instruments', { instType: 'SWAP' });
  return rows.filter(row => row.state === 'live' && row.settleCcy === 'USDT' &&
    row.instId.endsWith('-USDT-SWAP') && Number(row.tickSz) > 0);
}

export async function tickerSnapshot() {
  return marketRequest('market/tickers', { instType: 'SWAP' });
}

export function quoteFromRow(row) {
  return { last: Number(row.last), open: Number(row.open24h), ts: Number(row.ts) };
}

export async function history(id) {
  const params = { instId: id, bar: '1H', limit: 300 };
  const latest = await marketRequest('market/candles', params);
  if (!latest.length) return latest;
  const oldest = Math.min(...latest.map(row => Number(row[0])));
  const earlier = await marketRequest('market/history-candles', { ...params, after: oldest });
  return latest.concat(earlier);
}

// Start fewer than six requests per second per endpoint across the worker pool.
export async function scanPool(items, visit) {
  let next = 0;
  let nextStart = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      const start = Math.max(Date.now(), nextStart);
      nextStart = start + 185;
      await sleep(Math.max(0, start - Date.now()));
      await visit(item);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
}

export function quoteStream(getIds, onQuote, onState) {
  let socket, retry, heartbeat, lastMessage, reconnects = 0;
  let desired = new Set();
  function sync() {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const next = new Set(getIds());
    for (const [op, ids] of [
      ['unsubscribe', [...desired].filter(id => !next.has(id))],
      ['subscribe', [...next].filter(id => !desired.has(id))]
    ]) {
      if (ids.length) socket.send(JSON.stringify({ op, args: ids.map(instId => ({ channel: 'tickers', instId })) }));
    }
    desired = next;
  }
  function connect() {
    desired = new Set();
    socket = new WebSocket('wss://ws.okx.com:8443/ws/v5/public');
    const active = socket;
    active.onopen = () => {
      lastMessage = Date.now();
      sync();
      heartbeat = setInterval(() => {
        const idle = Date.now() - lastMessage;
        if (idle > 27000) active.close();
        else if (idle > 12000 && active.readyState === WebSocket.OPEN) active.send('ping');
      }, 5000);
    };
    active.onmessage = event => {
      lastMessage = Date.now();
      if (event.data === 'pong') return;
      try {
        const message = JSON.parse(event.data);
        for (const row of message.data ?? []) {
          reconnects = 0;
          onQuote(row.instId, quoteFromRow(row));
          onState(true);
        }
      } catch {
        // REST polling continues if a message cannot be decoded.
      }
    };
    active.onerror = () => active.close();
    active.onclose = () => {
      clearInterval(heartbeat);
      onState(false);
      clearTimeout(retry);
      retry = setTimeout(connect, Math.min(30000, 1500 * 2 ** reconnects++));
    };
  }
  connect();
  return sync;
}
