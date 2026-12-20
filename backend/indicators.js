/**
 * Market Indicators Calculator for MEXC Spot.
 * - Order Book Index (OB Index %): Bid dollar liquidity share across live order book depth.
 * - Multi-Timeframe RSI (15m, 1h, 2h, 3h, 4h): Wilder's 14-period RSI with 60m aggregation for 2h/3h.
 */

const RSI_TIMEFRAMES = ['15m', '1h', '2h', '3h', '4h'];

function normalizeRsiTimeframe(tf) {
  if (!tf) return '4h';
  const raw = String(tf).trim().toLowerCase();
  if (raw === '60m') return '1h';
  if (RSI_TIMEFRAMES.includes(raw)) return raw;
  return null;
}

function aggregateKlinesToHours(klines60m, bucketHours) {
  if (!Array.isArray(klines60m) || klines60m.length === 0) return [];
  const bucketMs = bucketHours * 3600 * 1000;
  const buckets = new Map();

  for (const k of klines60m) {
    if (!Array.isArray(k) || k.length < 5) continue;
    const openMs = Number(k[0]);
    const open = parseFloat(k[1]);
    const high = parseFloat(k[2]);
    const low = parseFloat(k[3]);
    const close = parseFloat(k[4]);
    if (!Number.isFinite(openMs) || !Number.isFinite(close) || close <= 0) continue;

    const key = Math.floor(openMs / bucketMs) * bucketMs;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, { t: key, lastOpenMs: openMs, open, high, low, close });
    } else {
      if (high > existing.high) existing.high = high;
      if (low < existing.low) existing.low = low;
      if (openMs >= existing.lastOpenMs) {
        existing.lastOpenMs = openMs;
        existing.close = close;
      }
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.t - b.t)
    .map((b) => [b.t, b.open, b.high, b.low, b.close]);
}

function calculateOrderBookIndex(depthData) {
  if (!depthData || !Array.isArray(depthData.bids) || !Array.isArray(depthData.asks)) {
    return {
      obiPct: 50.0,
      bidUsd: 0,
      askUsd: 0,
      bestBid: 0,
      bestAsk: 0
    };
  }

  let bidUsd = 0;
  let askUsd = 0;
  let bestBid = 0;
  let bestAsk = Infinity;

  for (let i = 0; i < depthData.bids.length; i++) {
    const price = parseFloat(depthData.bids[i][0] || 0);
    const qty = parseFloat(depthData.bids[i][1] || 0);
    if (price > 0 && qty > 0) {
      if (price > bestBid) bestBid = price;
      bidUsd += price * qty;
    }
  }

  for (let i = 0; i < depthData.asks.length; i++) {
    const price = parseFloat(depthData.asks[i][0] || 0);
    const qty = parseFloat(depthData.asks[i][1] || 0);
    if (price > 0 && qty > 0) {
      if (price < bestAsk) bestAsk = price;
      askUsd += price * qty;
    }
  }
  if (bestAsk === Infinity) bestAsk = 0;

  const totalUsd = bidUsd + askUsd;
  const obiPct = totalUsd > 0 ? (bidUsd / totalUsd) * 100 : 50.0;

  return {
    obiPct: parseFloat(obiPct.toFixed(2)),
    bidUsd: parseFloat(bidUsd.toFixed(2)),
    askUsd: parseFloat(askUsd.toFixed(2)),
    bestBid,
    bestAsk
  };
}

function calculateRsi(klines, period = 14) {
  if (!Array.isArray(klines) || klines.length <= period) {
    return 50.0;
  }

  const closes = klines
    .map((k) => parseFloat(Array.isArray(k) ? k[4] : k))
    .filter((c) => Number.isFinite(c) && c > 0);

  if (closes.length <= period) {
    return 50.0;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const currentGain = diff > 0 ? diff : 0;
    const currentLoss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + currentGain) / period;
    avgLoss = (avgLoss * (period - 1) + currentLoss) / period;
  }

  if (avgLoss === 0) return 100.0;
  const rs = avgGain / avgLoss;
  const rsi = 100.0 - 100.0 / (1.0 + rs);
  return parseFloat(rsi.toFixed(2));
}

function estimateMarketBuyFillPrice(depthData, quoteAmountUsdt) {
  if (!depthData || !Array.isArray(depthData.asks) || depthData.asks.length === 0) {
    return { bestAsk: 0, estimatedFillPrice: 0, availableAskUsd: 0 };
  }

  const sortedAsks = depthData.asks
    .map((lvl) => [parseFloat(lvl[0] || 0), parseFloat(lvl[1] || 0)])
    .filter(([p, q]) => p > 0 && q > 0)
    .sort((a, b) => a[0] - b[0]);

  if (sortedAsks.length === 0) {
    return { bestAsk: 0, estimatedFillPrice: 0, availableAskUsd: 0 };
  }

  const bestAsk = sortedAsks[0][0];
  let remainingUsdt = Number.isFinite(quoteAmountUsdt) && quoteAmountUsdt > 0 ? quoteAmountUsdt : 0;
  let totalBaseQty = 0;
  let totalQuoteSpent = 0;
  let availableAskUsd = 0;

  for (const [price, qty] of sortedAsks) {
    const levelUsd = price * qty;
    availableAskUsd += levelUsd;
    if (remainingUsdt > 0) {
      const spendHere = Math.min(remainingUsdt, levelUsd);
      totalBaseQty += spendHere / price;
      totalQuoteSpent += spendHere;
      remainingUsdt -= spendHere;
    }
  }

  const estimatedFillPrice = totalBaseQty > 0 ? totalQuoteSpent / totalBaseQty : bestAsk;
  return {
    bestAsk,
    estimatedFillPrice,
    availableAskUsd: parseFloat(availableAskUsd.toFixed(2)),
    insufficientDepth: remainingUsdt > 0.01
  };
}

module.exports = {
  RSI_TIMEFRAMES,
  normalizeRsiTimeframe,
  aggregateKlinesToHours,
  calculateOrderBookIndex,
  estimateMarketBuyFillPrice,
  calculateRsi
};
