/**
 * Market Indicators Calculator for MEXC Spot.
 * - Order Book Index (OB Index %): Bid dollar liquidity share across live order book depth.
 * - 4h RSI: Wilder's 14-period Relative Strength Index on 4-hour candlestick closes.
 */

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
  let bestAsk = 0;

  for (let i = 0; i < depthData.bids.length; i++) {
    const price = parseFloat(depthData.bids[i][0] || 0);
    const qty = parseFloat(depthData.bids[i][1] || 0);
    if (price > 0 && qty > 0) {
      if (i === 0) bestBid = price;
      bidUsd += price * qty;
    }
  }

  for (let i = 0; i < depthData.asks.length; i++) {
    const price = parseFloat(depthData.asks[i][0] || 0);
    const qty = parseFloat(depthData.asks[i][1] || 0);
    if (price > 0 && qty > 0) {
      if (i === 0) bestAsk = price;
      askUsd += price * qty;
    }
  }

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

module.exports = {
  calculateOrderBookIndex,
  calculateRsi
};
