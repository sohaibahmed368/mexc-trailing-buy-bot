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

  // Tick at 59700 (-0.5%) BUT OBI=55% (< 60%) -> must NOT buy, and holds Buy Zone at 59700 (until <= 59401.5)
  client.price = 59700;
  client.obiBidUsd = 55000;
  client.obiAskUsd = 45000;
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 0);
  assert.strictEqual(card.nextBuyTriggerPrice, 59700);

  // Tick at 59650 (-$50 inside zone) with OBI=65% BUT RSI high -> still holds 59700
  client.price = 59650;
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  client.rsiDirection = 'up';
  engine.rsiCache.clear();
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 0);
  assert.strictEqual(card.nextBuyTriggerPrice, 59700);

  // Tick breaks below 59401.5 (e.g. 59400) with RSI high -> Steps down Buy Zone to 59401.5!
  client.price = 59400;
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 0);
  assert(Math.abs(card.nextBuyTriggerPrice - 59401.5) < 0.01);

  // Reset card reference back to 60000 for clean Buy #1 -> Anti-loop -> Buy #2 -> TP Fill test
  card.referencePrice = 60000;
  card.localLowPrice = 60000;
  card.nextBuyTriggerPrice = 59700;
  client.price = 59700;
  client.rsiDirection = 'down';
  engine.rsiCache.clear();
  await engine.tick();
  assert.strictEqual(card.openPositions.length, 1, 'Buy #1 should open 1 sell limit position');
  assert.strictEqual(card.referencePrice, 59700);
  assert(Math.abs(card.nextBuyTriggerPrice - 59401.5) < 0.01);

  const pos1 = card.openPositions[0];
  assert.strictEqual(pos1.status, 'SELL_LIMIT_PLACED');
  assert(pos1.sellLimitPrice > 59700);

  // Anti-loop check: next tick at 59500 (> 59401.5) -> MUST NOT BUY AGAIN!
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

  // 3. Dedicated test for Upward Trail (+1%) and Hold-Band Step-Down
  client.price = 47000;
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  client.rsiDirection = 'down';
  engine.rsiCache.clear();

  const card2 = await engine.createCard({
    symbol: 'BTCUSDT',
    investmentUsdt: 10,
    priceDecreasePct: 0.5,
    upTrailPct: 1.0,
    targetObiPct: 60,
    targetRsi4h: 40,
    takeProfitPct: 0.6,
    dryRun: true
  });
  assert.strictEqual(card2.nextBuyTriggerPrice, 46765);

  // Price rises +1% to 47470 -> referencePrice & nextBuyTriggerPrice must move UP!
  client.price = 47470;
  await engine.tick();
  assert.strictEqual(card2.openPositions.length, 0);
  assert.strictEqual(card2.referencePrice, 47470);
  assert(Math.abs(card2.nextBuyTriggerPrice - 47232.65) < 0.01, 'Next Buy should move up to +0.5% above initial 47000');

  // Price rises further to 49000 -> Next Buy moves up to 49000 * 0.995 = 48755
  client.price = 49000;
  await engine.tick();
  assert.strictEqual(card2.referencePrice, 49000);
  assert(Math.abs(card2.nextBuyTriggerPrice - 48755) < 0.01);

  // Price dips -0.5% to 48755 with indicators TRUE -> BUYS at 48755!
  client.price = 48755;
  await engine.tick();
  assert.strictEqual(card2.openPositions.length, 1);
  assert.strictEqual(card2.referencePrice, 48755);

  // Price drops to 48500 (inside [48268.67 .. 48511.22]) with OBI FALSE -> Holds 48511.22
  client.price = 48500;
  client.obiBidUsd = 45000;
  client.obiAskUsd = 55000;
  await engine.tick();
  assert.strictEqual(card2.openPositions.length, 1);
  assert(Math.abs(card2.nextBuyTriggerPrice - 48511.225) < 0.01);

  // Crash to 46000 with indicators still FALSE -> Step-down moves active zone right above 46000
  client.price = 46000;
  await engine.tick();
  assert.strictEqual(card2.openPositions.length, 1);
  assert(card2.nextBuyTriggerPrice >= 46000 && card2.nextBuyTriggerPrice * 0.995 < 46000);

  // At 45950 (inside active zone) indicators turn TRUE -> BUYS at 45950!
  client.price = 45950;
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  await engine.tick();
  assert.strictEqual(card2.openPositions.length, 2, 'Should buy inside active band once indicators turn true');

  // 4. Exact user band numbers: 47000 -> 46645 band [46411.78..46645] -> 46410 steps down to 46411.78 -> 46200 buys!
  client.price = 47000;
  client.obiBidUsd = 40000;
  client.obiAskUsd = 60000;
  client.rsiDirection = 'down';
  engine.rsiCache.clear();

  const card3 = await engine.createCard({
    symbol: 'BTCUSDT',
    investmentUsdt: 10,
    priceDecreasePct: 0.5,
    upTrailPct: 1.0,
    targetObiPct: 60,
    targetRsi4h: 40,
    takeProfitPct: 5.0,
    dryRun: true
  });
  card3.referencePrice = 46645 / 0.995; // Exact user example 46645 trigger
  card3.nextBuyTriggerPrice = 46645;

  // Touch 46645 with OBI FALSE -> Holds at 46645
  client.price = 46645;
  await engine.tick();
  assert.strictEqual(card3.openPositions.length, 0);
  assert.strictEqual(card3.nextBuyTriggerPrice, 46645);

  // Drop -$50 to 46595 (still > 46411.78) and OBI turns TRUE -> BUYS at 46595!
  client.price = 46595;
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  await engine.tick();
  assert.strictEqual(card3.openPositions.length, 1, 'Should buy at 46595 inside hold band');

  // Next, test step-down when breaking below 46411.78 -> 46410 with OBI FALSE -> steps to 46411.78 -> 46200 buys!
  card3.referencePrice = 46645 / 0.995;
  card3.nextBuyTriggerPrice = 46645;
  client.price = 46410;
  client.obiBidUsd = 40000;
  client.obiAskUsd = 60000;
  await engine.tick();
  assert.strictEqual(card3.openPositions.length, 1);
  assert(Math.abs(card3.nextBuyTriggerPrice - 46411.775) < 0.01, 'Next Buy should shift to 46645 - 0.5% = 46411.78');

  // Now BTC is at 46200 (inside [46179.72 .. 46411.78]) and OBI turns TRUE -> BUYS #2 at 46200!
  client.price = 46200;
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  await engine.tick();
  assert.strictEqual(card3.openPositions.length, 2, 'Should buy at 46200 inside stepped-down band');

  // Even with open Sell Limits, drop to 45000 (OBI FALSE) then +1% bounce to 45450 -> moves Next Buy UP to 45222.75!
  client.price = 45000;
  client.obiBidUsd = 40000;
  client.obiAskUsd = 60000;
  await engine.tick();
  assert.strictEqual(card3.localLowPrice, 45000);

  client.price = 45450;
  await engine.tick();
  assert.strictEqual(card3.referencePrice, 45450);
  assert(Math.abs(card3.nextBuyTriggerPrice - 45222.75) < 0.01, 'Upward trail must raise Next Buy after +1% bounce from 45000');

  // Cleanup temp test dir
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('ALL TESTS PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
