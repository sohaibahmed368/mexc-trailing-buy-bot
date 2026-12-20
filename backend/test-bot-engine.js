const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { calculateOrderBookIndex, estimateMarketBuyFillPrice, calculateRsi, aggregateKlinesToHours } = require('./indicators');
const { decodeLimitDepthProtobuf } = require('./mexc-ws-depth');
const MexcDipGridEngine = require('./bot-engine');

class MockMexcClient {
  constructor() {
    this.price = 60000;
    this.obiBidUsd = 65000;
    this.obiAskUsd = 35000;
    this.customAsks = null;
    this.rsiDirection = 'down';
    this.orderSeq = 1;
    this.placedOrders = [];
    this.orderStatuses = new Map();
    this.baseFreeBalance = 0;
    this.requestedKlineIntervals = [];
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
    const asks = this.customAsks || [[String(this.price), String(this.obiAskUsd / this.price)]];
    return {
      bids: [[String(this.price - 0.01), String(this.obiBidUsd / Math.max(0.01, this.price - 0.01))]],
      asks
    };
  }

  async getKlines(symbol, interval = '4h', limit = 100) {
    this.requestedKlineIntervals.push(interval);
    // Generate `limit` candles ending near `this.price` with valid ascending timestamps
    const stepMs = interval === '15m' ? 900000 : (interval === '60m' ? 3600000 : 14400000);
    const count = Math.max(60, limit);
    const startTs = Date.now() - count * stepMs;
    const factor = this.rsiDirection === 'down' ? 0.996 : 1.004;
    const klines = [];
    let p = this.price / Math.pow(factor, count - 1);
    for (let i = 0; i < count; i++) {
      klines.push([startTs + i * stepMs, p, p, p, p]);
      p = p * factor;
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
  engine.buyCooldownMs = 0; // Rapid multi-tick simulation without waiting 10s between test dips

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
  card3.openPositions = [];
  card3.referencePrice = 46645 / 0.995;
  card3.nextBuyTriggerPrice = 46645;
  client.price = 46410;
  client.obiBidUsd = 40000;
  client.obiAskUsd = 60000;
  await engine.tick();
  assert.strictEqual(card3.openPositions.length, 0);
  assert(Math.abs(card3.nextBuyTriggerPrice - 46411.775) < 0.01, 'Next Buy should shift to 46645 - 0.5% = 46411.78');

  // Now BTC is at 46200 (inside [46179.72 .. 46411.78]) and OBI turns TRUE -> BUYS #2 at 46200!
  client.price = 46200;
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  await engine.tick();
  assert.strictEqual(card3.openPositions.length, 1, 'Should buy at 46200 inside stepped-down band');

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

  // 5. Lowest-open-buy spacing guard (39700 -> bounce block, empty-list 60k allow, partial-sell 39300 lowest lock)
  client.price = 40000;
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  client.rsiDirection = 'down';
  engine.rsiCache.clear();

  const card4 = await engine.createCard({
    symbol: 'BTCUSDT',
    investmentUsdt: 10,
    priceDecreasePct: 0.5,
    upTrailPct: 1.0,
    targetObiPct: 60,
    targetRsi4h: 40,
    takeProfitPct: 1.0, // 39700 sells at 40097
    dryRun: true
  });

  // Buy #1 at 39700
  client.price = 39700;
  await engine.tick();
  assert.strictEqual(card4.openPositions.length, 1);

  // Drop to 39300 with OBI FALSE -> localLowPrice = 39300, then bounce to 39800 (39700 still open!)
  client.price = 39300;
  client.obiBidUsd = 40000;
  client.obiAskUsd = 60000;
  await engine.tick();

  client.price = 39800; // +1% above 39300, but 39700 is still open (TP 40097)
  client.obiBidUsd = 65000;
  client.obiAskUsd = 35000;
  await engine.tick();
  // Next Buy must be capped at 39700 * 0.995 = 39501.50 (not 39800 * 0.995 = 39601)
  assert(Math.abs(card4.nextBuyTriggerPrice - 39501.5) < 0.01, 'Next Buy must stay capped at 0.5% below open 39700');

  // Dip to 39600 (< 0.5% from open 39700) -> MUST NOT BUY!
  client.price = 39600;
  await engine.tick();
  assert.strictEqual(card4.openPositions.length, 1, 'Must block buy within 0.5% of open 39700');

  // Now simulate market rallying above 40097 -> openPositions becomes EMPTY!
  client.price = 40200;
  await engine.tick();
  assert.strictEqual(card4.openPositions.length, 0, 'All positions should be sold');

  // Market moves to 60000 (fresh candle regime) then dips 0.5% -> empty list allows buying at 59700!
  client.price = 60000;
  engine.rsiCache.clear();
  await engine.tick();
  client.price = 59700;
  await engine.tick();
  assert.strictEqual(card4.openPositions.length, 1, 'Empty openPositions list allows normal buy at 59700');

  // Partial-sell scenario: openPositions = [39700, 39300, 39000, 38800], rally to 39500 sells 39000 & 38800
  card4.openPositions = [
    { id: 'p1', buyOrderId: 'b1', sellOrderId: 's1', buyPrice: 39700, sellLimitPrice: 40097, quantity: 0.001, investedUsdt: 10, expectedProfitUsdt: 0.1, status: 'SELL_LIMIT_PLACED', boughtAt: '' },
    { id: 'p2', buyOrderId: 'b2', sellOrderId: 's2', buyPrice: 39300, sellLimitPrice: 39693, quantity: 0.001, investedUsdt: 10, expectedProfitUsdt: 0.1, status: 'SELL_LIMIT_PLACED', boughtAt: '' },
    { id: 'p3', buyOrderId: 'b3', sellOrderId: 's3', buyPrice: 39000, sellLimitPrice: 39390, quantity: 0.001, investedUsdt: 10, expectedProfitUsdt: 0.1, status: 'SELL_LIMIT_PLACED', boughtAt: '' },
    { id: 'p4', buyOrderId: 'b4', sellOrderId: 's4', buyPrice: 38800, sellLimitPrice: 39188, quantity: 0.001, investedUsdt: 10, expectedProfitUsdt: 0.1, status: 'SELL_LIMIT_PLACED', boughtAt: '' }
  ];
  card4.referencePrice = 38800;
  card4.localLowPrice = 38800;

  client.price = 39500; // Sells p3 & p4, leaving [39700, 39300] (lowest open = 39300)
  engine.rsiCache.clear();
  await engine.tick();
  assert.strictEqual(card4.openPositions.length, 2);
  assert(Math.abs(card4.nextBuyTriggerPrice - 39300 * 0.995) < 0.01, 'Next Buy must be capped at 0.5% below lowest remaining open 39300');

  // Drop to 39200 (< 0.5% below 39300) -> BLOCKED!
  client.price = 39200;
  await engine.tick();
  assert.strictEqual(card4.openPositions.length, 2, 'Must block buy at 39200 (< 0.5% below lowest open 39300)');

  // Drop to 39103 (<= 39300 * 0.995 = 39103.5) -> ALLOWED!
  client.price = 39103;
  await engine.tick();
  assert.strictEqual(card4.openPositions.length, 3, 'Should buy at 39103 (>= 0.5% below lowest open 39300)');

  // 6. Multi-timeframe RSI tests (15m, 1h->60m, 2h/3h merged from 60m, 4h)
  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const sample60m = [
    [baseTs + 0 * 3600000, 100, 105, 99, 102],
    [baseTs + 1 * 3600000, 102, 108, 101, 107],
    [baseTs + 2 * 3600000, 107, 110, 104, 105],
    [baseTs + 3 * 3600000, 105, 112, 104, 111],
    [baseTs + 4 * 3600000, 111, 115, 109, 114],
    [baseTs + 5 * 3600000, 114, 118, 113, 116]
  ];
  const merged2h = aggregateKlinesToHours(sample60m, 2);
  assert.strictEqual(merged2h.length, 3, '6 hourly candles should merge into 3 x 2h candles');
  assert.strictEqual(merged2h[0][4], 107);
  assert.strictEqual(merged2h[1][4], 111);
  assert.strictEqual(merged2h[2][4], 116);

  const merged3h = aggregateKlinesToHours(sample60m, 3);
  assert.strictEqual(merged3h.length, 2, '6 hourly candles should merge into 2 x 3h candles');
  assert.strictEqual(merged3h[0][4], 105);
  assert.strictEqual(merged3h[1][4], 116);

  client.requestedKlineIntervals = [];
  engine.rsiCache.clear();
  for (const tf of ['15m', '1h', '2h', '3h', '4h']) {
    const tfCard = await engine.createCard({
      symbol: 'BTCUSDT',
      investmentUsdt: 10,
      priceDecreasePct: 0.5,
      targetObiPct: 60,
      targetRsi4h: 45,
      rsiTimeframe: tf,
      takeProfitPct: 0.6,
      dryRun: true
    });
    assert.strictEqual(tfCard.rsiTimeframe, tf);
    assert(tfCard.currentRsi4h < 45, `${tf} RSI should compute low RSI in downtrend`);
  }
  assert(client.requestedKlineIntervals.includes('15m'));
  assert(client.requestedKlineIntervals.includes('60m'));
  assert(client.requestedKlineIntervals.includes('4h'));
  assert(!client.requestedKlineIntervals.includes('1h'), 'MEXC requires 60m instead of 1h');
  assert(!client.requestedKlineIntervals.includes('2h'), '2h must aggregate from 60m');
  assert(!client.requestedKlineIntervals.includes('3h'), '3h must aggregate from 60m');

  // 7. 35-card round-robin rate cap & WAF cooldown circuit breaker tests
  const syms35 = Array.from({ length: 35 }, (_, i) => `COIN${i + 1}USDT`);
  let depthCallsInTick = 0;
  let klineCallsInTick = 0;
  let klineSymbolsRequested = [];
  let tickerCallsInTick = 0;
  let simulateWaf = false;
  let coin1PriceOverride = null;

  const rateClient = {
    hasCredentials: () => true,
    normalizeSymbol: (s) => String(s).toUpperCase().trim(),
    async getAllTickerPrices() {
      tickerCallsInTick++;
      if (simulateWaf) throw new Error('MEXC Public API Error: MEXC WAF Rate Limit / Access Denied');
      return syms35.map((sym, idx) => ({
        symbol: sym,
        price: String(idx === 0 && coin1PriceOverride !== null ? coin1PriceOverride : 100 + idx)
      }));
    },
    async getDepth(symbol) {
      depthCallsInTick++;
      const idx = syms35.indexOf(symbol);
      const p = idx >= 0 ? (idx === 0 && coin1PriceOverride !== null ? coin1PriceOverride : 100 + idx) : 100;
      return { bids: [[String(p), '60']], asks: [[String(p), '40']] };
    },
    async getKlines(symbol) {
      klineCallsInTick++;
      klineSymbolsRequested.push(symbol);
      return Array.from({ length: 30 }, (_, i) => {
        const c = i % 2 === 0 ? 102 : 99;
        return [Date.now() - (30 - i) * 3600000, c, c, c, c];
      });
    }
  };

  let deltaEmittedCount = 0;
  const rateIo = { emit: (ev, data) => { if (ev === 'cards_tick') deltaEmittedCount = data.length; } };
  const tmpDir35 = fs.mkdtempSync(path.join(os.tmpdir(), 'mexc-bot-35-'));
  const eng35 = new MexcDipGridEngine(rateClient, rateIo, tmpDir35);
  eng35.cards = syms35.map((sym, idx) => ({
    id: `c35_${idx}`,
    symbol: sym,
    investmentUsdt: 10,
    priceDecreasePct: 0.5,
    upTrailPct: 1.0,
    targetObiPct: 60,
    targetRsi4h: 40,
    rsiTimeframe: '4h',
    takeProfitPct: 0.6,
    dryRun: true,
    active: true,
    startPrice: 100 + idx,
    referencePrice: 100 + idx,
    localLowPrice: 100 + idx,
    nextBuyTriggerPrice: (100 + idx) * 0.995,
    currentPrice: 100 + idx,
    currentObiPct: 50,
    bidUsd: 0,
    askUsd: 0,
    currentRsi4h: 50,
    lastCheck: { priceDropMet: false, obiMet: false, rsiMet: false, checkedAt: '' },
    openPositions: [],
    completedTrades: [],
    totalTradesCompleted: 0,
    totalProfitUsdt: 0,
    lastError: null
  }));

  await eng35.tick();
  assert.strictEqual(deltaEmittedCount, 35, 'All 35 cards must receive live price updates in cards_tick');
  assert(depthCallsInTick <= 4, `Depth calls per tick must be capped <= 4 (got ${depthCallsInTick})`);
  assert(klineCallsInTick <= 4, `Kline calls per tick must be capped <= 4 (got ${klineCallsInTick})`);

  // Inject fresh WS OBI for all 35 symbols -> 0 REST depth calls & all 35 cards get exact WS OBI immediately!
  depthCallsInTick = 0;
  syms35.forEach((sym, idx) => {
    eng35.wsDepth.latestObi.set(sym, {
      obiPct: 60 + (idx % 10),
      bidUsd: 60000,
      askUsd: 40000,
      bestBid: 100,
      bestAsk: 101,
      fetchedAt: Date.now(),
      source: 'ws'
    });
  });
  await eng35.tick();
  assert.strictEqual(depthCallsInTick, 0, 'Fresh WS OBI must eliminate REST /depth calls');
  assert.strictEqual(eng35.cards[0].currentObiPct, 60);
  assert.strictEqual(eng35.cards[34].currentObiPct, 64);

  // Verify protobuf depth decoder on synthetic MEXC PushDataV3ApiWrapper payload
  const encodeVarint = (n) => {
    const out = [];
    let v = n;
    while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>= 7; }
    out.push(v);
    return Buffer.from(out);
  };
  const ldField = (fieldNo, buf) => Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(buf.length), buf]);
  const item = (p, q) => Buffer.concat([ldField(1, Buffer.from(p)), ldField(2, Buffer.from(q))]);
  const limitDepths = Buffer.concat([ldField(1, item('50001', '2')), ldField(2, item('50000', '3'))]);
  const wrapper = Buffer.concat([
    ldField(1, Buffer.from('spot@public.limit.depth.v3.api.pb@BTCUSDT@20')),
    ldField(3, Buffer.from('BTCUSDT')),
    ldField(313, limitDepths)
  ]);
  const decodedProto = decodeLimitDepthProtobuf(wrapper);
  assert.strictEqual(decodedProto.symbol, 'BTCUSDT');
  assert.strictEqual(decodedProto.asks[0][0], 50001);
  assert.strictEqual(decodedProto.bids[0][0], 50000);

  // Verify live RSI recalculates in-memory on price movement with 0 extra kline API calls for COIN1USDT
  const rsiCard = eng35.cards[0];
  const prevRsi = rsiCard.currentRsi4h;
  klineSymbolsRequested = [];
  coin1PriceOverride = 140;
  await eng35.tick();
  assert(rsiCard.currentRsi4h > prevRsi, `Live RSI should rise when price jumps 100->140 (was ${prevRsi}, got ${rsiCard.currentRsi4h})`);
  assert(!klineSymbolsRequested.includes('COIN1USDT'), 'COIN1USDT should NOT re-fetch klines during cache TTL');

  // Simulate WAF error -> cooldown engages and blocks next tick from hammering MEXC
  simulateWaf = true;
  tickerCallsInTick = 0;
  await eng35.tick();
  assert.strictEqual(tickerCallsInTick, 1);
  assert(eng35.wafCooldownUntil > Date.now(), 'WAF cooldown timer must activate');

  tickerCallsInTick = 0;
  await eng35.tick();
  assert.strictEqual(tickerCallsInTick, 0, 'Must skip MEXC requests during active WAF cooldown');

  eng35.stop();
  fs.rmSync(tmpDir35, { recursive: true, force: true });

  // 8. AAPLONUSDT Wide-Spread Bug Reproduction + Ask VWAP Slippage + 10s Cooldown Guard
  const tmpDirAapl = fs.mkdtempSync(path.join(os.tmpdir(), 'mexc-bot-aapl-'));
  const aaplClient = new MockMexcClient();
  aaplClient.price = 340.52;
  aaplClient.obiBidUsd = 65000;
  aaplClient.obiAskUsd = 35000;
  aaplClient.rsiDirection = 'down';
  aaplClient.getAllTickerPrices = async () => [{ symbol: 'AAPLONUSDT', price: String(aaplClient.price) }];

  const aaplEngine = new MexcDipGridEngine(aaplClient, null, tmpDirAapl);
  const aaplCard = await aaplEngine.createCard({
    symbol: 'AAPLONUSDT',
    investmentUsdt: 10,
    priceDecreasePct: 0.5,
    upTrailPct: 1.0,
    targetObiPct: 60,
    targetRsi4h: 50,
    rsiTimeframe: '1h',
    takeProfitPct: 0.6,
    dryRun: false
  });
  assert(Math.abs(aaplCard.nextBuyTriggerPrice - 338.8174) < 0.01);

  // Last trade drops to 338.80 (-0.51%), BUT bestAsk on order book is still 340.74 -> MUST BLOCK BUY!
  aaplClient.price = 338.80;
  aaplClient.customAsks = [['340.74', '5']];
  await aaplEngine.tick();
  assert.strictEqual(aaplCard.openPositions.length, 0, 'Must NOT buy when bestAsk (340.74) > nextBuy (338.82)');

  // Now bestAsk drops to 338.80, BUT only $4 is at 338.80 and $6 is at 340.74 -> VWAP > 338.82 -> MUST BLOCK!
  aaplClient.customAsks = [['338.80', String(4 / 338.80)], ['340.74', '5']];
  const est = estimateMarketBuyFillPrice({ asks: aaplClient.customAsks }, 10);
  assert(est.estimatedFillPrice > 339.5, 'Mixed depth VWAP should exceed trigger');
  await aaplEngine.tick();
  assert.strictEqual(aaplCard.openPositions.length, 0, 'Must block Market Buy when Ask VWAP slippage exceeds trigger');

  // Now full $10+ liquidity exists at 338.80 -> Buy #1 executes!
  aaplClient.customAsks = [['338.80', '1']];
  aaplClient.placedOrders = [];
  await aaplEngine.tick();
  assert.strictEqual(aaplCard.openPositions.length, 1, 'Should execute Buy #1 when real Ask VWAP <= trigger');

  // Immediately on next tick (<10s), even if price & ask drop to 336.50, 10s cooldown blocks rapid double-buy
  aaplClient.price = 336.50;
  aaplClient.customAsks = [['336.50', '1']];
  await aaplEngine.tick();
  assert.strictEqual(aaplCard.openPositions.length, 1, '10s buy cooldown must prevent back-to-back tick double buys');

  // After 10s passes, if bestAsk is 338.00 (> 338.80*0.995 = 337.106), spacing guard STILL blocks
  aaplEngine.lastBuyAtByCard.set(aaplCard.id, Date.now() - 11000);
  aaplClient.price = 336.50; // last trade dipped
  aaplClient.customAsks = [['338.00', '1']]; // ask didn't dip 0.5%
  await aaplEngine.tick();
  assert.strictEqual(aaplCard.openPositions.length, 1, 'Ask spacing guard must block buy within 0.5% of open 338.80');

  // When bestAsk actually drops <= 337.106 (e.g. 337.00), Buy #2 succeeds!
  aaplClient.customAsks = [['337.00', '1']];
  await aaplEngine.tick();
  assert.strictEqual(aaplCard.openPositions.length, 2, 'Buy #2 executes once Ask is >= 0.5% below open Buy #1');

  aaplEngine.stop();
  fs.rmSync(tmpDirAapl, { recursive: true, force: true });

  // 9. TAOUSDT 0.01 Step-Size Partial Sell Profit Fix (must NOT record -30.62% fake loss!)
  const tmpDirTao = fs.mkdtempSync(path.join(os.tmpdir(), 'mexc-bot-tao-'));
  const taoClient = new MockMexcClient();
  taoClient.price = 172.00;
  taoClient.obiBidUsd = 70000;
  taoClient.obiAskUsd = 30000;
  taoClient.rsiDirection = 'down';
  taoClient.getAllTickerPrices = async () => [{ symbol: 'TAOUSDT', price: String(taoClient.price) }];
  taoClient.getSymbolRules = async () => ({
    symbol: 'TAOUSDT',
    baseAsset: 'TAO',
    quoteAsset: 'USDT',
    baseAssetPrecision: 3,
    quotePrecision: 2,
    quoteAmountPrecision: 1,
    baseSizePrecision: 0.01
  });
  taoClient.getBalances = async () => [
    { asset: 'USDT', free: 500, locked: 0 },
    { asset: 'TAO', free: taoClient.baseFreeBalance, locked: 0 }
  ];

  const taoEngine = new MexcDipGridEngine(taoClient, null, tmpDirTao);
  const taoCard = await taoEngine.createCard({
    symbol: 'TAOUSDT',
    investmentUsdt: 4.96,
    priceDecreasePct: 0.5,
    upTrailPct: 1.0,
    targetObiPct: 60,
    targetRsi4h: 50,
    rsiTimeframe: '2h',
    takeProfitPct: 0.6,
    dryRun: false
  });
  taoClient.price = 171.05; // 4.96 / 171.05 = 0.028997 TAO -> stepSize 0.01 sells 0.02 TAO
  await taoEngine.tick();
  assert.strictEqual(taoCard.openPositions.length, 1, 'TAOUSDT should open 1 position');
  const taoPos = taoCard.openPositions[0];
  assert.strictEqual(taoPos.quantity, 0.02, 'Sell limit qty should floor to 0.01 stepSize (0.02)');
  assert(taoPos.boughtQty > 0.028, 'Original boughtQty (~0.029) must be preserved on position');

  // Fill the 0.02 Sell Limit @ +0.6% (~172.08 -> received ~3.4416)
  taoClient.fillSellOrder(taoPos.sellOrderId);
  await taoEngine.tick();
  assert.strictEqual(taoCard.openPositions.length, 0, 'Position should close after SELL fills');
  assert.strictEqual(taoCard.completedTrades.length, 1);
  const taoTrade = taoCard.completedTrades[0];
  assert(taoTrade.profitUsdt > 0, `TAOUSDT partial step sell profitUsdt must be positive, got ${taoTrade.profitUsdt}`);
  assert(taoTrade.profitPct > 0.5 && taoTrade.profitPct < 0.7, `TAOUSDT profitPct should reflect ~+0.6% on sold qty, got ${taoTrade.profitPct}%`);
  assert(taoTrade.unsoldDustQty > 0.008, `Unsold dust qty (~0.009) should be tracked, got ${taoTrade.unsoldDustQty}`);

  // Also test legacy openPosition WITHOUT boughtQty field (existing server cards recovery)
  const legacyPos = {
    id: 'pos_legacy_tao',
    buyOrderId: 'mock_buy_legacy',
    sellOrderId: 'mock_sell_legacy',
    buyPrice: 171.31,
    sellLimitPrice: 172.34,
    quantity: 0.02,
    investedUsdt: 4.96,
    status: 'SELL_LIMIT_PLACED',
    boughtAt: new Date().toISOString()
  };
  taoCard.openPositions.push(legacyPos);
  taoClient.orderStatuses.set('mock_sell_legacy', {
    orderId: 'mock_sell_legacy',
    status: 'FILLED',
    executedQty: '0.02',
    cummulativeQuoteQty: '3.4468'
  });
  await taoEngine.tick();
  assert.strictEqual(taoCard.completedTrades.length, 2);
  assert(taoCard.completedTrades[0].profitUsdt > 0, `Legacy TAO position without boughtQty must also compute positive profitUsdt (~+$0.0205), got ${taoCard.completedTrades[0].profitUsdt}`);
  taoEngine.stop();
  fs.rmSync(tmpDirTao, { recursive: true, force: true });

  // 10. Decoupled Fast Tick + Slow Background REST Sync (47 cards emit ~2.5s updates without blocking)
  const tmpDir47 = fs.mkdtempSync(path.join(os.tmpdir(), 'mexc-bot-47-'));
  const client47 = new MockMexcClient();
  client47.price = 100;
  const prices47 = [];
  for (let i = 1; i <= 47; i++) prices47.push({ symbol: `FAST${i}USDT`, price: '100' });
  client47.getAllTickerPrices = async () => prices47;
  client47.getKlines = async () => {
    await new Promise((r) => setTimeout(r, 120)); // slow REST endpoint simulation
    const stepMs = 3600000;
    const startTs = Date.now() - 100 * stepMs;
    return Array.from({ length: 100 }, (_, i) => [startTs + i * stepMs, 100, 100, 100, 100]);
  };
  const emittedFast = [];
  const io47 = { emit: (ev, data) => { if (ev === 'cards_tick') emittedFast.push(data.length); } };
  const eng47 = new MexcDipGridEngine(client47, io47, tmpDir47);
  for (let i = 1; i <= 47; i++) {
    await eng47.createCard({
      symbol: `FAST${i}USDT`,
      investmentUsdt: 10,
      priceDecreasePct: 0.5,
      targetObiPct: 60,
      targetRsi4h: 50,
      rsiTimeframe: '1h',
      takeProfitPct: 0.6,
      dryRun: true
    });
  }
  eng47.isRunning = true;
  // Trigger slow REST sync in background, then run fast tick({ syncRest: false }) concurrently
  const slowPromise = eng47._syncSlowRest(eng47.cards, new Map(prices47.map((p) => [p.symbol, 100])));
  const fastStart = Date.now();
  await eng47.tick({ syncRest: false });
  const fastElapsed = Date.now() - fastStart;
  assert(fastElapsed < 80, `Fast tick must stay unblocked (<80ms) while slow REST runs, took ${fastElapsed}ms`);
  assert.strictEqual(emittedFast[0], 47, 'Fast tick must emit cards_tick for all 47 active cards immediately');
  await slowPromise;
  eng47.stop();
  fs.rmSync(tmpDir47, { recursive: true, force: true });

  // Stop timers & cleanup temp test dir
  engine.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('ALL TESTS PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
