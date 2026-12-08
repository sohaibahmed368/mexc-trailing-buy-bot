const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { calculateOrderBookIndex, calculateRsi } = require('./indicators');
const MexcDipGridEngine = require('./bot-engine');

class MockMexcClient {
  constructor() {
    this.price = 60000;
    this.obiBidUsd = 65000;
    this.obiAskUsd = 35000;
    this.rsiDirection = 'down';
    this.orderSeq = 1;
    this.placedOrders = [];
    this.orderStatuses = new Map();
    this.baseFreeBalance = 0;
  }

  hasCredentials() {
    return true;
  }

  normalizeSymbol(sym) {
    return String(sym).toUpperCase().trim();
  }

  async getTickerPrice() {
    return this.price;
  }

  async getAllTickerPrices() {
    return [{ symbol: 'BTCUSDT', price: String(this.price) }];
  }

  async getDepth() {
    return {
      bids: [[String(this.price - 1), String(this.obiBidUsd / (this.price - 1))]],
      asks: [[String(this.price + 1), String(this.obiAskUsd / (this.price + 1))]]
    };
  }

  async getKlines() {
    // Generate 30 4h candles driving RSI either low (<=35) or high (>=65)
    const klines = [];
    let p = 65000;
    for (let i = 0; i < 30; i++) {
      p = this.rsiDirection === 'down' ? p * 0.992 : p * 1.008;
      klines.push([0, p, p, p, p]);
    }
    return klines;
  }

  async getSymbolRules() {
    return {
      symbol: 'BTCUSDT',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      baseAssetPrecision: 6,
      quotePrecision: 2,
      quoteAmountPrecision: 1,
      baseSizePrecision: 0.000001
    };
  }

  formatPrice(price, quotePrecision = 2) {
    return Number(price).toFixed(quotePrecision);
  }

  floorQuantity(qty, precision = 6, baseSizePrecision = 0) {
    if (baseSizePrecision > 0) {
      const steps = Math.floor(qty / baseSizePrecision);
      return parseFloat((steps * baseSizePrecision).toFixed(6));
    }
    const f = Math.pow(10, precision);
    return Math.floor(qty * f) / f;
  }

  async getBalances() {
    return [
      { asset: 'USDT', free: 500, locked: 0 },
      { asset: 'BTC', free: this.baseFreeBalance, locked: 0 }
    ];
  }

  async placeOrder({ symbol, side, type, quantity, quoteOrderQty, price }) {
    const id = `mock_${side.toLowerCase()}_${this.orderSeq++}`;
    this.placedOrders.push({ id, symbol, side, type, quantity, quoteOrderQty, price });

    if (side === 'BUY' && type === 'MARKET') {
      const spent = parseFloat(quoteOrderQty);
      const qty = spent / this.price;
      this.baseFreeBalance += qty;
      const record = {
        orderId: id,
        status: 'FILLED',
        executedQty: String(qty),
        cummulativeQuoteQty: String(spent)
      };
      this.orderStatuses.set(id, record);
      return record;
    }

    if (side === 'SELL' && type === 'LIMIT') {
      this.baseFreeBalance = Math.max(0, this.baseFreeBalance - parseFloat(quantity));
      const record = {
        orderId: id,
        status: 'NEW',
        executedQty: '0',
        cummulativeQuoteQty: '0',
        limitPrice: parseFloat(price),
        qty: parseFloat(quantity)
      };
      this.orderStatuses.set(id, record);
      return record;
    }

    throw new Error('Unsupported mock order');
  }

  async getOrder(symbol, orderId) {
    return this.orderStatuses.get(orderId) || { orderId, status: 'NEW' };
  }

  fillSellOrder(orderId) {
    const rec = this.orderStatuses.get(orderId);
    assert(rec, `Order ${orderId} not found`);
    rec.status = 'FILLED';
    rec.executedQty = String(rec.qty);
    rec.cummulativeQuoteQty = String((rec.qty * rec.limitPrice).toFixed(6));
  }
}

async function runTests() {
  // 1. Indicators unit checks
  const obi = calculateOrderBookIndex({
    bids: [['100', '6']],
    asks: [['100', '4']]
  });
  assert.strictEqual(obi.obiPct, 60);

  const downKlines = Array.from({ length: 25 }, (_, i) => [0, 100, 100, 100, 100 - i * 2]);
  assert(calculateRsi(downKlines, 14) < 20, 'Downtrend should produce low RSI');

  const upKlines = Array.from({ length: 25 }, (_, i) => [0, 100, 100, 100, 100 + i * 2]);
  assert(calculateRsi(upKlines, 14) > 80, 'Uptrend should produce high RSI');

  // 2. Engine workflow test ($60,000 -> 0.5% drop -> Buy + Sell Limit -> Anti-Loop -> 2nd Dip -> TP Hit)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mexc-bot-test-'));
  const client = new MockMexcClient();
  const engine = new MexcDipGridEngine(client, null, tmpDir);

  const card = await engine.createCard({
    symbol: 'BTCUSDT',
    investmentUsdt: 10,
    priceDecreasePct: 0.5,
    targetObiPct: 60,
    targetRsi4h: 40,
    takeProfitPct: 0.6,
    dryRun: false
  });

  assert.strictEqual(card.startPrice, 60000);
  assert.strictEqual(card.nextBuyTriggerPrice, 59700);
  assert.strictEqual(card.openPositions.length, 0);

  // Tick at 60000 (OBI=65%, RSI low) -> must NOT buy because price has not dropped 0.5%
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 0);

  // Tick at 59800 (-0.33%) -> must NOT buy
  client.price = 59800;
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 0);

  // Tick at 59700 (-0.5%) BUT OBI=55% (< 60%) -> must NOT buy
  client.price = 59700;
  client.obiBidUsd = 55000;
  client.obiAskUsd = 45000;
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 0);

  // Tick at 59700 with OBI=65% BUT RSI high -> must NOT buy
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  client.rsiDirection = 'up';
  engine.rsiCache.clear();
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 0);

  // Tick at 59700 with OBI=65% AND RSI low -> BUY #1 + SELL LIMIT #1!
  client.rsiDirection = 'down';
  engine.rsiCache.clear();
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 1, 'Buy #1 should open 1 sell limit position');
  assert.strictEqual(card.referencePrice, 59700);
  assert(Math.abs(card.nextBuyTriggerPrice - 59401.5) < 0.01);

  const pos1 = card.openPositions[0];
  assert.strictEqual(pos1.status, 'SELL_LIMIT_PLACED');
  assert(pos1.sellLimitPrice > 59700);

  // Anti-loop check: next tick still at 59700 (or 59500) -> MUST NOT BUY AGAIN!
  client.price = 59500;
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 1, 'Anti-loop guard must prevent buying before 0.5% drop');

  // Second dip to 59401 (<= 59401.5) -> BUY #2 + SELL LIMIT #2!
  client.price = 59401;
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 2, 'Buy #2 should open second sell limit position');
  assert(Math.abs(card.referencePrice - 59401) < 1e-6, 'Reference price should update to Buy #2 price');

  // Simulate Sell Limit #2 filling on MEXC
  const pos2 = card.openPositions[0];
  client.fillSellOrder(pos2.sellOrderId);
  client.price = pos2.sellLimitPrice;
  await engine.tick();

  assert.strictEqual(card.openPositions.length, 1, 'Only Position #1 should remain open');
  assert.strictEqual(card.totalTradesCompleted, 1);
  assert(card.totalProfitUsdt > 0, 'Completed sell must record positive profit');
  assert(card.referencePrice >= pos2.sellLimitPrice - 0.01);

  // Cleanup temp test dir
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('ALL TESTS PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
