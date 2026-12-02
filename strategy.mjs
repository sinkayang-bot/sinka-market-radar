export const HOUR = 3_600_000;
export const MODEL = Object.freeze({
  horizon: 6,
  minimumSamples: 12,
  atrRisk: 1.25,
  rewardRisk: 2,
  entryTolerance: 0.25,
  roundTripCost: 0.0012
});

export function candlesFromRows(rows) {
  const byTime = new Map();
  for (const [time, open, high, low, close, , , , confirmed] of rows) {
    const [ts, o, h, l, c] = [time, open, high, low, close].map(Number);
    if (confirmed === '1' && ts > 0 && l > 0 && h >= Math.max(o, c) &&
        l <= Math.min(o, c) && [ts, o, h, l, c].every(Number.isFinite)) {
      byTime.set(ts, { ts, o, h, l, c });
    }
  }
  const sorted = [...byTime.values()].sort((a, b) => a.ts - b.ts);
  let start = 0;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].ts - sorted[i - 1].ts !== HOUR) start = i;
  }
  return sorted.slice(start);
}

function indicators(candles) {
  let fast = candles[0].c;
  let slow = fast;
  let atr = candles[0].h - candles[0].l;
  return candles.map((bar, i) => {
    const prev = candles[Math.max(0, i - 1)].c;
    const range = Math.max(bar.h - bar.l, Math.abs(bar.h - prev), Math.abs(bar.l - prev));
    fast += (bar.c - fast) * 2 / 21;
    slow += (bar.c - slow) * 2 / 51;
    atr += (range - atr) / 14;
    const trend = atr > 0 ? (fast - slow) / atr : 0;
    const direction = trend >= 0.35 && bar.c > fast ? 1 :
      trend <= -0.35 && bar.c < fast ? -1 : 0;
    return { ...bar, atr, direction, trend };
  });
}

export function bracket(entry, atr, direction, tick) {
  const units = (price, round) => Number((round(price / tick) * tick).toPrecision(14));
  const risk = atr * MODEL.atrRisk;
  const stop = units(entry - direction * risk, direction === 1 ? Math.floor : Math.ceil);
  const target = units(entry + direction * Math.abs(entry - stop) * MODEL.rewardRisk,
    direction === 1 ? Math.floor : Math.ceil);
  if (stop <= 0 || target <= 0 || direction * (target - entry) <= 0 ||
      direction * (entry - stop) <= 0) return null;
  return { entry, stop, target };
}

export function simulate(candles, start, levels, direction) {
  const { stop, target } = levels;
  for (let i = start; i < start + MODEL.horizon; i++) {
    const { o, h, l } = candles[i];
    if (direction * (o - stop) <= 0) return { exit: o, end: i };
    if (direction * (o - target) >= 0) return { exit: target, end: i };
    const stopHit = direction === 1 ? l <= stop : h >= stop;
    if (stopHit) return { exit: stop, end: i };
    const targetHit = direction === 1 ? h >= target : l <= target;
    if (targetHit) return { exit: target, end: i };
  }
  const end = start + MODEL.horizon - 1;
  return { exit: candles[end].c, end };
}

function lowerBound(wins, n) {
  if (!n) return 0;
  const p = wins / n;
  const z = 1.96;
  const z2 = z ** 2;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) /
    (1 + z2 / n);
}

export function analyze(candles, tick) {
  if (candles.length < 90 || !(tick > 0)) return null;
  const series = indicators(candles);
  const latest = series.at(-1);
  const stats = {
    1: { samples: 0, wins: 0, totalR: 0 },
    '-1': { samples: 0, wins: 0, totalR: 0 }
  };
  for (let i = 60; i + MODEL.horizon < series.length; i++) {
    const { direction, atr, c } = series[i];
    const entry = series[i + 1].o;
    if (!direction || Math.abs(entry - c) > atr * MODEL.entryTolerance) continue;
    const levels = bracket(entry, atr, direction, tick);
    if (!levels) continue;
    const outcome = simulate(series, i + 1, levels, direction);
    const net = direction * (outcome.exit - entry) - entry * MODEL.roundTripCost;
    const data = stats[direction];
    data.samples++;
    data.wins += Number(net > 0);
    data.totalR += net / Math.abs(entry - levels.stop);
    i = outcome.end - 1;
  }
  const data = stats[latest.direction];
  const sample = data?.samples ?? 0;
  return {
    ...latest, tick, bars: candles.length, sample, wins: data?.wins ?? 0,
    winRate: sample ? data.wins / sample : null,
    expectedR: sample ? data.totalR / sample : null,
    confidenceFloor: lowerBound(data?.wins ?? 0, sample)
  };
}

export function tradePlan(analysis, quote, now = Date.now()) {
  if (!analysis) return { reason: '歷史資料不足或尚未載入' };
  if (now - (analysis.ts + HOUR) > 1.2 * HOUR) return { reason: '已收盤 K 線尚未更新' };
  if (!analysis.direction) return { reason: '趨勢條件未成立' };
  const reference = bracket(analysis.c, analysis.atr, analysis.direction, analysis.tick);
  if (analysis.sample < MODEL.minimumSamples) {
    return { levels: reference, reason: '同方向歷史樣本不足，僅顯示試算價位' };
  }
  if (analysis.expectedR <= 0) {
    return { levels: reference, reason: '扣除假設成本後，歷史平均報酬未達正值，僅顯示試算價位' };
  }
  if (!quote || !(quote.last > 0) || now - quote.ts > 60_000) {
    return { levels: reference, reason: '即時報價延遲，僅顯示試算價位' };
  }
  if (Math.abs(quote.last - analysis.c) > analysis.atr * MODEL.entryTolerance) {
    return { levels: reference, reason: '現價已離開進場區，等待回到參考價附近' };
  }
  const levels = bracket(quote.last, analysis.atr, analysis.direction, analysis.tick);
  if (!levels) return { reason: '價格級距不足以建立交易規劃' };
  return { levels };
}
