const fs = require('fs');
const path = require('path');
const {
  calculateOrderBookIndex,
  estimateMarketBuyFillPrice,
  calculateRsi,
  normalizeRsiTimeframe,
  aggregateKlinesToHours
} = require('./indicators');
const { MexcWsDepthManager } = require('./mexc-ws-depth');

/**
 * MexcDipGridEngine
 *
 * Clean card-based trading engine:
 * 1. Card starts at current live price (referencePrice).
 * 2. Waits until price drops >= priceDecreasePct below referencePrice.
 * 3. Simultaneously checks live MEXC OB Index (>= targetObiPct) and 4h RSI (<= targetRsi4h).
 * 4. When all 3 conditions are TRUE -> executes Market Buy and immediately places a Sell Limit on MEXC.
 * 5. Updates referencePrice to the executed buyPrice so it will NOT loop-buy at the same price;
 *    next buy can only trigger after another >= priceDecreasePct drop below that buyPrice.
 * 6. Tracks open Sell Limits on MEXC; when filled, logs realized Take Profit and updates referencePrice.
 */
class MexcDipGridEngine {
  constructor(mexcClient, io = null, dataDir = path.join(__dirname, 'data')) {
    this.mexcClient = mexcClient;
    this.io = io;
    this.dataDir = dataDir;
    this.cardsPath = path.join(this.dataDir, 'cards.json');
    this.cardsBakPath = path.join(this.dataDir, 'cards.bak.json');
    this.logsPath = path.join(this.dataDir, 'logs.json');

    this.cards = [];
    this.logs = [];
    this.pollIntervalMs = 2500;
    this.restSyncIntervalMs = 1200;
    this.intervalId = null;
    this.restSyncTimer = null;
    this.isRunning = false;
    this.isTickRunning = false;
    this.isRestSyncRunning = false;
    this.lastTickDurationMs = 0;
    this.lastPriceMap = new Map();
    this.processingCards = new Set();
    this.rsiCache = new Map(); // symbol:tf -> { rsi, fetchedAt }
    this.obiCache = new Map(); // symbol -> { obiPct, bidUsd, askUsd, fetchedAt }
    this.posCheckCache = new Map(); // posId -> lastCheckedMs
    this.lastBuyAtByCard = new Map(); // cardId -> timestampMs
    this.lastGuardLogByCard = new Map(); // cardId -> timestampMs
    this.buyCooldownMs = 10000;
    this.depthCursor = 0;
    this.wafCooldownUntil = 0;
    this.wafConsecutiveHits = 0;
    this.lastMissingCredsWarnAt = 0;
    this.logsSaveTimer = null;
    this.cardsSaveTimer = null;
    this.wsDepth = new MexcWsDepthManager((msg) => this.log(`[WS DEPTH] ${msg}`, 'warning'));

    this._initStorage();
  }

  _syncWsDepth() {
    if (!this.isRunning || !this.wsDepth) return;
    const activeSymbols = Array.from(new Set(this.cards.filter((c) => c.active).map((c) => c.symbol)));
    this.wsDepth.syncSymbols(activeSymbols);
  }

  _initStorage() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }

    for (const filePath of [this.cardsPath, this.cardsBakPath]) {
      if (fs.existsSync(filePath)) {
        try {
          const raw = fs.readFileSync(filePath, 'utf8').trim();
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              this.cards = parsed;
              break;
            }
          }
        } catch (_) {
          // Try backup file
        }
      }
    }

    if (fs.existsSync(this.logsPath)) {
      try {
        const rawLogs = fs.readFileSync(this.logsPath, 'utf8').trim();
        if (rawLogs) {
          const parsedLogs = JSON.parse(rawLogs);
          if (Array.isArray(parsedLogs)) {
            this.logs = parsedLogs.slice(0, 150);
          }
        }
      } catch (_) {
        this.logs = [];
      }
    }
  }

  _saveCards() {
    if (this.cardsSaveTimer) {
      clearTimeout(this.cardsSaveTimer);
      this.cardsSaveTimer = null;
    }
    try {
      const json = JSON.stringify(this.cards, null, 2);
      const tmpPath = `${this.cardsPath}.tmp`;
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, this.cardsPath);
      fs.writeFileSync(this.cardsBakPath, json, 'utf8');
    } catch (err) {
      console.error('Failed to persist cards:', err.message);
    }
  }

  _scheduleCardsSave(delayMs = 5000) {
    if (this.cardsSaveTimer) return;
    this.cardsSaveTimer = setTimeout(() => {
      this.cardsSaveTimer = null;
      this._saveCards();
    }, delayMs);
  }

  _scheduleLogsSave() {
    if (this.logsSaveTimer) return;
    this.logsSaveTimer = setTimeout(() => {
      this.logsSaveTimer = null;
      try {
        fs.writeFileSync(this.logsPath, JSON.stringify(this.logs.slice(0, 150), null, 2), 'utf8');
      } catch (_) {}
    }, 500);
  }

  log(message, type = 'info', symbol = null) {
    const entry = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      message,
      type,
      symbol
    };
    this.logs.unshift(entry);
    if (this.logs.length > 150) {
      this.logs = this.logs.slice(0, 150);
    }
    this._scheduleLogsSave();
    if (this.io) {
      this.io.emit('log_new', entry);
    }
  }

  emitCards() {
    if (this.io) {
      this.io.emit('cards_update', this.getCards());
    }
  }

  emitCardDeltas(cardsSubset) {
    if (!this.io || !Array.isArray(cardsSubset) || cardsSubset.length === 0) return;
    const deltas = cardsSubset.map((c) => ({
      id: c.id,
      currentPrice: c.currentPrice,
      referencePrice: c.referencePrice,
      localLowPrice: c.localLowPrice,
      nextBuyTriggerPrice: c.nextBuyTriggerPrice,
      currentObiPct: c.currentObiPct,
      bidUsd: c.bidUsd,
      askUsd: c.askUsd,
      currentRsi4h: c.currentRsi4h,
      rsiTimeframe: c.rsiTimeframe,
      lastCheck: c.lastCheck,
      lastError: c.lastError
    }));
    this.io.emit('cards_tick', deltas);
  }

  async _runWithConcurrency(items, concurrency, workerFn, delayMs = 0) {
    if (!Array.isArray(items) || items.length === 0) return;
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (idx < items.length) {
        const current = items[idx++];
        await workerFn(current);
        if (delayMs > 0 && idx < items.length) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    });
    await Promise.all(workers);
  }

  _triggerWafCooldown(sourceMsg) {
    this.wafConsecutiveHits = Math.min(4, (this.wafConsecutiveHits || 0) + 1);
    const waitSec = this.wafConsecutiveHits === 1
      ? 60
      : (this.wafConsecutiveHits === 2 ? 180 : 300);
    const alreadyCooling = Date.now() < this.wafCooldownUntil;
    this.wafCooldownUntil = Date.now() + waitSec * 1000;
    if (!alreadyCooling) {
      this.log(`⏸️ [WAF COOLDOWN ${waitSec}s] ${sourceMsg} — pausing MEXC requests for ${waitSec}s so IP recovers cleanly.`, 'warning');
    }
  }

  getCards() {
    return this.cards;
  }

  getLogs() {
    return this.logs;
  }

  clearLogs() {
    this.logs = [];
    this._scheduleLogsSave();
    if (this.io) {
      this.io.emit('logs_init', []);
    }
  }

  start() {
    this.stop();
    this.isRunning = true;
    this._syncWsDepth();

    // Fast loop: fetches 1 lightweight ticker batch + evaluates WS OBI / live RSI + emits 2.5s UI updates
    const scheduleNext = (delayMs) => {
      if (!this.isRunning) return;
      this.intervalId = setTimeout(async () => {
        const startedAt = Date.now();
        try {
          await this.tick({ syncRest: false });
        } catch (err) {
          this.log(`Engine tick error: ${err.message}`, 'error');
        }
        const elapsed = Date.now() - startedAt;
        const nextDelay = Math.max(250, this.pollIntervalMs - elapsed);
        scheduleNext(nextDelay);
      }, delayMs);
    };
    scheduleNext(this.pollIntervalMs);

    // Background sequential REST loop: refreshes klines/fallback depth & open Sell Limits without blocking fast ticks
    const scheduleRestSync = (delayMs) => {
      if (!this.isRunning) return;
      this.restSyncTimer = setTimeout(async () => {
        try {
          const activeCards = this.cards.filter((c) => c.active);
          if (activeCards.length > 0 && Date.now() >= this.wafCooldownUntil) {
            await this._syncSlowRest(activeCards, this.lastPriceMap);
          }
        } catch (err) {
          this.log(`Engine background sync error: ${err.message}`, 'error');
        }
        scheduleRestSync(this.restSyncIntervalMs);
      }, delayMs);
    };
    scheduleRestSync(400);

    this.log(`Dip-Grid Engine started (fast poll ${(this.pollIntervalMs / 1000).toFixed(1)}s + background REST sync).`, 'success');
  }

  stop() {
    this.isRunning = false;
    if (this.wsDepth) {
      this.wsDepth.stop();
    }
    if (this.intervalId) {
      clearTimeout(this.intervalId);
      this.intervalId = null;
    }
    if (this.restSyncTimer) {
      clearTimeout(this.restSyncTimer);
      this.restSyncTimer = null;
    }
    if (this.cardsSaveTimer) {
      clearTimeout(this.cardsSaveTimer);
      this.cardsSaveTimer = null;
    }
    if (this.logsSaveTimer) {
      clearTimeout(this.logsSaveTimer);
      this.logsSaveTimer = null;
    }
  }

  _getLowestOpenBuyPrice(card) {
    if (!Array.isArray(card.openPositions) || card.openPositions.length === 0) {
      return null;
    }
    let minBuy = Infinity;
    for (const pos of card.openPositions) {
      const bp = parseFloat(pos.buyPrice);
      if (Number.isFinite(bp) && bp > 0 && bp < minBuy) {
        minBuy = bp;
      }
    }
    return minBuy === Infinity ? null : minBuy;
  }

  _computeNextBuyTrigger(card) {
    const decFactor = 1 - card.priceDecreasePct / 100;
    const baseTrigger = card.referencePrice * decFactor;
    const lowestOpen = this._getLowestOpenBuyPrice(card);
    if (lowestOpen === null) {
      return baseTrigger;
    }
    return Math.min(baseTrigger, lowestOpen * decFactor);
  }

  async _fetchKlinesForTimeframe(symbol, tf, kline60mCache = null) {
    if (tf === '15m') {
      return await this.mexcClient.getKlines(symbol, '15m', 100);
    }
    if (tf === '1h') {
      if (kline60mCache && kline60mCache.has(symbol)) {
        return kline60mCache.get(symbol).slice(-100);
      }
      return await this.mexcClient.getKlines(symbol, '60m', 100);
    }
    if (tf === '2h' || tf === '3h') {
      const hours = tf === '2h' ? 2 : 3;
      const needed60m = hours === 3 ? 360 : 240;
      let k60 = kline60mCache && kline60mCache.get(symbol);
      if (!k60 || k60.length < needed60m) {
        k60 = await this.mexcClient.getKlines(symbol, '60m', needed60m);
        if (kline60mCache) kline60mCache.set(symbol, k60);
      }
      return aggregateKlinesToHours(k60, hours);
    }
    return await this.mexcClient.getKlines(symbol, '4h', 100);
  }

  _extractClosedCloses(klines) {
    if (!Array.isArray(klines) || klines.length < 2) return [];
    return klines
      .slice(0, -1)
      .map((k) => parseFloat(Array.isArray(k) ? k[4] : k))
      .filter((c) => Number.isFinite(c) && c > 0);
  }

  _computeLiveRsi(cacheEntry, livePrice = null, fallbackRsi = 50.0) {
    if (!cacheEntry) return fallbackRsi;
    if (
      Array.isArray(cacheEntry.closedCloses) &&
      cacheEntry.closedCloses.length >= 14 &&
      Number.isFinite(livePrice) &&
      livePrice > 0
    ) {
      return calculateRsi([...cacheEntry.closedCloses, livePrice], 14);
    }
    return cacheEntry.rsi !== undefined ? cacheEntry.rsi : fallbackRsi;
  }

  async _getSymbolIndicators(symbol, depthCache = null, rsiTimeframe = '4h', kline60mCache = null) {
    let obiData = { obiPct: 50.0, bidUsd: 0, askUsd: 0, bestBid: 0, bestAsk: 0 };
    try {
      const depth = depthCache && depthCache.has(symbol)
        ? depthCache.get(symbol)
        : await this.mexcClient.getDepth(symbol, 100);
      if (depthCache && !depthCache.has(symbol)) {
        depthCache.set(symbol, depth);
      }
      obiData = calculateOrderBookIndex(depth);
    } catch (_) {
      // Keep neutral fallback if transient depth error occurs
    }

    const tf = normalizeRsiTimeframe(rsiTimeframe) || '4h';
    const cacheKey = `${symbol}:${tf}`;
    let rsiValue = 50.0;
    const now = Date.now();
    const cached = this.rsiCache.get(cacheKey);
    if (cached && now - cached.fetchedAt < 15000) {
      rsiValue = cached.rsi;
    } else {
      try {
        const klines = await this._fetchKlinesForTimeframe(symbol, tf, kline60mCache);
        rsiValue = calculateRsi(klines, 14);
        const closedCloses = this._extractClosedCloses(klines);
        this.rsiCache.set(cacheKey, { rsi: rsiValue, closedCloses, fetchedAt: now });
      } catch (_) {
        if (cached) rsiValue = cached.rsi;
      }
    }

    return { ...obiData, rsi: rsiValue, rsi4h: rsiValue, rsiTimeframe: tf };
  }

  async createCard({
    symbol,
    investmentUsdt,
    priceDecreasePct,
    upTrailPct = 1.0,
    targetObiPct,
    targetRsi4h,
    targetRsi,
    rsiTimeframe = '4h',
    takeProfitPct,
    dryRun = false
  }) {
    const normSymbol = this.mexcClient.normalizeSymbol(symbol);
    if (!normSymbol) throw new Error('Coin symbol is required.');

    const normTf = normalizeRsiTimeframe(rsiTimeframe);
    if (!normTf) {
      throw new Error('RSI Timeframe must be one of: 15m, 1h, 2h, 3h, 4h.');
    }

    const parsedInvestment = parseFloat(investmentUsdt);
    const parsedDecrease = parseFloat(priceDecreasePct);
    const parsedUpTrail = upTrailPct === undefined || upTrailPct === null || upTrailPct === '' ? 1.0 : parseFloat(upTrailPct);
    const parsedObi = parseFloat(targetObiPct);
    const parsedRsi = parseFloat(targetRsi !== undefined && targetRsi !== null ? targetRsi : targetRsi4h);
    const parsedTp = parseFloat(takeProfitPct);

    if (!Number.isFinite(parsedInvestment) || parsedInvestment <= 0) {
      throw new Error('Investment amount (USDT) must be greater than 0.');
    }
    if (!Number.isFinite(parsedDecrease) || parsedDecrease <= 0 || parsedDecrease >= 100) {
      throw new Error('Price decrease percentage must be between 0.01% and 99%.');
    }
    if (!Number.isFinite(parsedUpTrail) || parsedUpTrail <= 0 || parsedUpTrail >= 100) {
      throw new Error('Upward trail percentage must be between 0.01% and 99%.');
    }
    if (!Number.isFinite(parsedObi) || parsedObi < 0 || parsedObi > 100) {
      throw new Error('OB Index threshold must be between 0% and 100%.');
    }
    if (!Number.isFinite(parsedRsi) || parsedRsi < 0 || parsedRsi > 100) {
      throw new Error(`${normTf} RSI threshold must be between 0 and 100.`);
    }
    if (!Number.isFinite(parsedTp) || parsedTp <= 0 || parsedTp >= 500) {
      throw new Error('Take Profit (Sell Limit %) must be greater than 0.');
    }

    if (!dryRun && !this.mexcClient.hasCredentials()) {
      throw new Error('Connect MEXC API keys first, or switch card to Simulation Mode.');
    }

    const startPrice = await this.mexcClient.getTickerPrice(normSymbol);
    if (!Number.isFinite(startPrice) || startPrice <= 0) {
      throw new Error(`Unable to fetch live price for ${normSymbol} from MEXC.`);
    }

    const indicators = await this._getSymbolIndicators(normSymbol, null, normTf);
    const nextBuyTriggerPrice = startPrice * (1 - parsedDecrease / 100);

    const card = {
      id: `card_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      symbol: normSymbol,
      investmentUsdt: parsedInvestment,
      priceDecreasePct: parsedDecrease,
      upTrailPct: parsedUpTrail,
      targetObiPct: parsedObi,
      targetRsi4h: parsedRsi,
      rsiTimeframe: normTf,
      takeProfitPct: parsedTp,
      dryRun: Boolean(dryRun),
      active: true,
      createdAt: new Date().toISOString(),
      startPrice,
      referencePrice: startPrice,
      localLowPrice: startPrice,
      nextBuyTriggerPrice,
      currentPrice: startPrice,
      currentObiPct: indicators.obiPct,
      bidUsd: indicators.bidUsd,
      askUsd: indicators.askUsd,
      currentRsi4h: indicators.rsi,
      lastCheck: {
        priceDropMet: false,
        obiMet: indicators.obiPct >= parsedObi,
        rsiMet: indicators.rsi <= parsedRsi,
        checkedAt: new Date().toISOString()
      },
      openPositions: [],
      completedTrades: [],
      totalTradesCompleted: 0,
      totalProfitUsdt: 0,
      lastError: null
    };

    this.cards.unshift(card);
    this._saveCards();
    this._syncWsDepth();
    this.emitCards();

    this.log(
      `Card created for ${normSymbol} [${dryRun ? 'SIM' : 'LIVE'}] | Start: $${startPrice} | Next Buy <= $${nextBuyTriggerPrice.toFixed(4)} (-${parsedDecrease}%) | OBI >= ${parsedObi}% | ${normTf} RSI <= ${parsedRsi} | Sell Limit: +${parsedTp}%`,
      'success',
      normSymbol
    );

    return card;
  }

  toggleCard(id) {
    const card = this.cards.find((c) => c.id === id);
    if (!card) throw new Error('Card not found.');
    card.active = !card.active;
    this._saveCards();
    this._syncWsDepth();
    this.emitCards();
    this.log(
      `Card ${card.symbol} ${card.active ? 'RESUMED' : 'PAUSED'}.`,
      card.active ? 'success' : 'warning',
      card.symbol
    );
    return card;
  }

  async deleteCard(id, cancelOpenMexcOrders = false) {
    const idx = this.cards.findIndex((c) => c.id === id);
    if (idx === -1) throw new Error('Card not found.');

    const card = this.cards[idx];
    if (cancelOpenMexcOrders && !card.dryRun && this.mexcClient.hasCredentials()) {
      for (const pos of card.openPositions || []) {
        if (pos.sellOrderId && !String(pos.sellOrderId).startsWith('dry_')) {
          try {
            await this.mexcClient.cancelOrder(card.symbol, pos.sellOrderId);
            this.log(`Cancelled open MEXC Sell Limit #${pos.sellOrderId} for ${card.symbol}.`, 'warning', card.symbol);
          } catch (err) {
            this.log(`Could not cancel Sell Limit #${pos.sellOrderId}: ${err.message}`, 'warning', card.symbol);
          }
        }
      }
    }

    this.cards.splice(idx, 1);
    this._saveCards();
    this._syncWsDepth();
    this.emitCards();
    this.log(`Removed card for ${card.symbol}.`, 'info', card.symbol);
  }

  async _syncSlowRest(activeCards, priceMap = new Map(), depthCache = new Map()) {
    if (this.isRestSyncRunning) return false;
    if (!Array.isArray(activeCards) || activeCards.length === 0) return false;
    if (Date.now() < this.wafCooldownUntil) return false;

    this.isRestSyncRunning = true;
    try {
      const now = Date.now();
      const uniqueSymbols = Array.from(new Set(activeCards.map((c) => c.symbol)));
      const kline60mCache = new Map();

      // Use real-time WebSocket depth for all symbols when fresh (60s window for quiet stocks); only fallback to REST depth otherwise
      const symbolsNeedingRestDepth = uniqueSymbols.filter((sym) => {
        const wsObi = this.wsDepth ? this.wsDepth.getFreshObi(sym, 60000) : null;
        if (wsObi) {
          this.obiCache.set(sym, wsObi);
          return false;
        }
        return true;
      });

      const prioritySymbols = [];
      for (const card of activeCards) {
        if (!symbolsNeedingRestDepth.includes(card.symbol)) continue;
        const lp = priceMap.get(card.symbol);
        if (!Number.isFinite(lp) || lp <= 0) continue;
        const trig = this._computeNextBuyTrigger(card);
        if (lp <= trig * 1.01 || !this.obiCache.has(card.symbol)) {
          if (!prioritySymbols.includes(card.symbol)) prioritySymbols.push(card.symbol);
        }
      }

      let depthSymbols = [];
      if (symbolsNeedingRestDepth.length <= 2) {
        depthSymbols = symbolsNeedingRestDepth;
      } else {
        const selected = new Set(prioritySymbols.slice(0, 1));
        for (let step = 0; step < symbolsNeedingRestDepth.length && selected.size < 2; step++) {
          const sym = symbolsNeedingRestDepth[(this.depthCursor + step) % symbolsNeedingRestDepth.length];
          selected.add(sym);
        }
        this.depthCursor = (this.depthCursor + 2) % symbolsNeedingRestDepth.length;
        depthSymbols = Array.from(selected);
      }

      // Identify expired RSI entries (60s TTL for >=1h, 30s for 15m; warm up uncached faster while capping per-cycle calls)
      const expiredRsiTasks = [];
      const seenRsiKeys = new Set();
      for (const card of activeCards) {
        const tf = normalizeRsiTimeframe(card.rsiTimeframe) || '4h';
        card.rsiTimeframe = tf;
        const key = `${card.symbol}:${tf}`;
        if (seenRsiKeys.has(key)) continue;
        seenRsiKeys.add(key);

        const ttlMs = tf === '15m' ? 30000 : 60000;
        const cached = this.rsiCache.get(key);
        if (!cached || now - cached.fetchedAt >= ttlMs) {
          const lp = priceMap.get(card.symbol);
          const nearBuy = Number.isFinite(lp) && lp <= this._computeNextBuyTrigger(card) * 1.015;
          expiredRsiTasks.push({ symbol: card.symbol, tf, key, priority: (!cached || nearBuy) ? 0 : 1 });
        }
      }
      expiredRsiTasks.sort((a, b) => a.priority - b.priority);
      const rsiBatch = uniqueSymbols.length <= 4 ? expiredRsiTasks : expiredRsiTasks.slice(0, 4);

      const symbolsNeeding60m = Array.from(new Set(
        rsiBatch.filter((t) => t.tf === '1h' || t.tf === '2h' || t.tf === '3h').map((t) => t.symbol)
      ));

      // Strictly sequential paced fetching (concurrency 1, 80ms gap) so Akamai WAF never sees bursts
      await this._runWithConcurrency(depthSymbols, 1, async (sym) => {
        if (Date.now() < this.wafCooldownUntil) return;
        try {
          const depth = await this.mexcClient.getDepth(sym, 100);
          depthCache.set(sym, depth);
          const obiData = calculateOrderBookIndex(depth);
          this.obiCache.set(sym, { ...obiData, fetchedAt: Date.now() });
        } catch (err) {
          const msg = err.message || '';
          if (msg.includes('Access Denied') || msg.includes('WAF') || msg.includes('403') || msg.includes('429')) {
            this._triggerWafCooldown(msg);
          }
        }
      }, 80);

      if (symbolsNeeding60m.length > 0 && Date.now() >= this.wafCooldownUntil) {
        await this._runWithConcurrency(symbolsNeeding60m, 1, async (sym) => {
          if (Date.now() < this.wafCooldownUntil) return;
          try {
            const needs360 = rsiBatch.some((t) => t.symbol === sym && t.tf === '3h');
            const needs240 = rsiBatch.some((t) => t.symbol === sym && t.tf === '2h');
            const limit = needs360 ? 360 : (needs240 ? 240 : 100);
            const k60 = await this.mexcClient.getKlines(sym, '60m', limit);
            kline60mCache.set(sym, k60);
          } catch (err) {
            const msg = err.message || '';
            if (msg.includes('Access Denied') || msg.includes('WAF') || msg.includes('403') || msg.includes('429')) {
              this._triggerWafCooldown(msg);
            }
          }
        }, 80);
      }

      if (rsiBatch.length > 0 && Date.now() >= this.wafCooldownUntil) {
        await this._runWithConcurrency(rsiBatch, 1, async ({ symbol, tf, key }) => {
          if (Date.now() < this.wafCooldownUntil) return;
          try {
            const klines = await this._fetchKlinesForTimeframe(symbol, tf, kline60mCache);
            const rsi = calculateRsi(klines, 14);
            const closedCloses = this._extractClosedCloses(klines);
            this.rsiCache.set(key, { rsi, closedCloses, fetchedAt: Date.now() });
          } catch (err) {
            const msg = err.message || '';
            if (msg.includes('Access Denied') || msg.includes('WAF') || msg.includes('403') || msg.includes('429')) {
              this._triggerWafCooldown(msg);
            }
          }
        }, 80);
      }

      // Check live open Sell Limits: urgent (near TP or SELL_RETRY_PENDING) immediately + capped round-robin sweep (max 8 far positions per cycle)
      let structuralChanged = false;
      const urgentPosIds = new Set();
      const bgCandidates = [];
      for (const card of activeCards) {
        if (card.dryRun || !Array.isArray(card.openPositions) || card.openPositions.length === 0) continue;
        const lp = priceMap.get(card.symbol) || card.currentPrice;
        for (const p of card.openPositions) {
          if (p.status === 'SELL_RETRY_PENDING' || (Number.isFinite(lp) && lp > 0 && lp >= p.sellLimitPrice * 0.992)) {
            urgentPosIds.add(p.id);
          } else {
            const lastChecked = this.posCheckCache.get(p.id) || 0;
            if (now - lastChecked >= 45000) {
              bgCandidates.push({ id: p.id, lastChecked });
            }
          }
        }
      }
      bgCandidates.sort((a, b) => a.lastChecked - b.lastChecked);
      const targetPosIds = new Set(urgentPosIds);
      for (const item of bgCandidates.slice(0, 8)) {
        targetPosIds.add(item.id);
      }

      const cardsToCheck = activeCards.filter(
        (c) => !c.dryRun && Array.isArray(c.openPositions) && c.openPositions.some((p) => targetPosIds.has(p.id))
      );

      await this._runWithConcurrency(cardsToCheck, 1, async (card) => {
        if (Date.now() < this.wafCooldownUntil) return;
        const livePrice = priceMap.get(card.symbol) || card.currentPrice;
        if (!Number.isFinite(livePrice) || livePrice <= 0) return;
        const sellChanged = await this._checkOpenSellLimits(card, livePrice, targetPosIds);
        if (sellChanged) structuralChanged = true;
      }, 60);

      if (structuralChanged && this.isRunning) {
        this._saveCards();
        this.emitCards();
      }
      return structuralChanged;
    } finally {
      this.isRestSyncRunning = false;
    }
  }

  async tick(options = {}) {
    if (this.isTickRunning) return;
    const activeCards = this.cards.filter((c) => c.active);
    if (activeCards.length === 0) return;

    if (Date.now() < this.wafCooldownUntil) {
      return;
    }

    const syncRest = options.syncRest !== undefined ? options.syncRest : !this.isRunning;
    this.isTickRunning = true;
    const tickStartedAt = Date.now();
    try {
      const priceMap = new Map();
      try {
        const allPrices = await this.mexcClient.getAllTickerPrices();
        if (Array.isArray(allPrices)) {
          allPrices.forEach((p) => {
            if (p && p.symbol && p.price) {
              priceMap.set(p.symbol, parseFloat(p.price));
            }
          });
        }
        this.lastPriceMap = priceMap;
        this.wafConsecutiveHits = 0;
      } catch (err) {
        const msg = err.message || '';
        if (msg.includes('Access Denied') || msg.includes('WAF') || msg.includes('403') || msg.includes('429')) {
          this._triggerWafCooldown(msg);
        } else {
          this.log(`Failed fetching ticker prices: ${msg}`, 'warning');
        }
        return;
      }

      const now = Date.now();
      const depthCache = new Map();
      let structuralChanged = false;
      let tickChanged = false;

      // When tick() is invoked standalone (e.g., tests or manual trigger), run slow REST sync inline
      if (syncRest) {
        const restChanged = await this._syncSlowRest(activeCards, priceMap, depthCache);
        if (restChanged) structuralChanged = true;
      }

      // Evaluate dry-run open Sell Limits on every fast tick
      for (const card of activeCards) {
        if (card.dryRun && Array.isArray(card.openPositions) && card.openPositions.length > 0) {
          const lp = priceMap.get(card.symbol);
          if (Number.isFinite(lp) && lp > 0) {
            const sellChanged = await this._checkOpenSellLimits(card, lp);
            if (sellChanged) structuralChanged = true;
          }
        }
      }

      for (const card of activeCards) {
        const livePrice = priceMap.get(card.symbol);
        if (!Number.isFinite(livePrice) || livePrice <= 0) continue;

        if (card.currentPrice !== livePrice) {
          card.currentPrice = livePrice;
          tickChanged = true;
        }

        // Track local bottom & Upward Trail: works both before first buy and even when open sell limits exist
        const upTrailPct = Number.isFinite(Number(card.upTrailPct)) && Number(card.upTrailPct) > 0
          ? Number(card.upTrailPct)
          : 1.0;

        if (!Number.isFinite(card.localLowPrice) || card.localLowPrice <= 0) {
          card.localLowPrice = Math.min(card.referencePrice || livePrice, livePrice);
        }
        if (livePrice < card.localLowPrice) {
          card.localLowPrice = livePrice;
          tickChanged = true;
        }

        const upBase = Math.min(card.referencePrice, card.localLowPrice);
        if (livePrice >= upBase * (1 + upTrailPct / 100)) {
          card.referencePrice = livePrice;
          card.localLowPrice = livePrice;
          card.nextBuyTriggerPrice = this._computeNextBuyTrigger(card);
          this.log(
            `📈 [UPWARD TRAIL] ${card.symbol} rose +${upTrailPct}% from $${upBase} to $${livePrice}. Next Buy updated to $${card.nextBuyTriggerPrice.toFixed(4)}.`,
            'info',
            card.symbol
          );
          structuralChanged = true;
        }

        // Read live WS / cached OBI and live-price-recalculated RSI
        const rsiTf = card.rsiTimeframe || '4h';
        const wsObi = this.wsDepth ? this.wsDepth.getFreshObi(card.symbol, 60000) : null;
        const cachedObi = wsObi || this.obiCache.get(card.symbol);
        const obiData = depthCache.has(card.symbol)
          ? calculateOrderBookIndex(depthCache.get(card.symbol))
          : (cachedObi || { obiPct: card.currentObiPct || 50.0, bidUsd: card.bidUsd || 0, askUsd: card.askUsd || 0, bestAsk: 0 });
        const cachedRsi = this.rsiCache.get(`${card.symbol}:${rsiTf}`);
        const rsiVal = this._computeLiveRsi(cachedRsi, livePrice, card.currentRsi4h || 50.0);

        card.currentObiPct = obiData.obiPct;
        card.bidUsd = obiData.bidUsd;
        card.askUsd = obiData.askUsd;
        card.currentRsi4h = rsiVal;
        card.nextBuyTriggerPrice = this._computeNextBuyTrigger(card);

        // A Market Buy executes at bestAsk, not last trade price (prevents wide-spread fills above trigger/spacing)
        const buyCheckPrice = obiData.bestAsk > 0 ? obiData.bestAsk : livePrice;
        const priceDropMet = buyCheckPrice <= card.nextBuyTriggerPrice;
        const obiMet = obiData.obiPct >= card.targetObiPct;
        const rsiMet = rsiVal <= card.targetRsi4h;

        card.lastCheck = {
          priceDropMet,
          obiMet,
          rsiMet,
          checkedAt: new Date().toISOString()
        };
        tickChanged = true;

        // Execute Buy + Sell Limit if ALL 3 gates pass;
        // otherwise keep Next Buy armed inside [nextBuy*(1-D), nextBuy] and only step down when buyCheckPrice breaks below nextBuy*(1-D)
        const decFactor = 1 - card.priceDecreasePct / 100;
        if (priceDropMet && obiMet && rsiMet && !this.processingCards.has(card.id)) {
          const lastBuyMs = this.lastBuyAtByCard.get(card.id) || 0;
          if (now - lastBuyMs >= this.buyCooldownMs) {
            this.processingCards.add(card.id);
            try {
              const executed = await this._executeBuyAndPlaceSellLimit(card, buyCheckPrice, depthCache.get(card.symbol) || null);
              if (executed) structuralChanged = true;
            } finally {
              this.processingCards.delete(card.id);
            }
          }
        } else if (priceDropMet && !(obiMet && rsiMet)) {
          const stepDownThreshold = card.nextBuyTriggerPrice * decFactor;
          if (buyCheckPrice <= stepDownThreshold && decFactor > 0) {
            let newTrigger = card.nextBuyTriggerPrice;
            let steps = 0;
            while (buyCheckPrice <= newTrigger * decFactor && steps < 500) {
              newTrigger = newTrigger * decFactor;
              steps++;
            }
            card.nextBuyTriggerPrice = newTrigger;
            card.referencePrice = newTrigger / decFactor;
            card.localLowPrice = Math.min(card.localLowPrice, buyCheckPrice);
            this.log(
              `📉 [STEP DOWN] ${card.symbol} broke below $${stepDownThreshold.toFixed(4)} at $${buyCheckPrice} (OBI ${obiData.obiPct}% vs ≥${card.targetObiPct}%, ${rsiTf} RSI ${rsiVal} vs ≤${card.targetRsi4h}). Active Buy Zone shifted to <= $${newTrigger.toFixed(4)} (next step: $${(newTrigger * decFactor).toFixed(4)}).`,
              'info',
              card.symbol
            );
            structuralChanged = true;
          }
        }
      }

      if (structuralChanged) {
        this._saveCards();
        this.emitCards();
      } else if (tickChanged) {
        this._scheduleCardsSave(5000);
        this.emitCardDeltas(activeCards);
      }
    } finally {
      this.lastTickDurationMs = Date.now() - tickStartedAt;
      this.isTickRunning = false;
    }
  }

  async _checkOpenSellLimits(card, livePrice, targetPosIds = null) {
    if (!Array.isArray(card.openPositions) || card.openPositions.length === 0) {
      return false;
    }

    if (!card.dryRun && !this.mexcClient.hasCredentials()) {
      const now = Date.now();
      if (now - (this.lastMissingCredsWarnAt || 0) >= 60000) {
        this.lastMissingCredsWarnAt = now;
        this.log('⚠️ MEXC API keys are not connected — open Sell Limits cannot be checked until you reconnect your API keys in the sidebar.', 'warning');
      }
      return false;
    }

    let changed = false;
    const resolvedIds = new Set();
    const positionsSnapshot = [...card.openPositions];

    for (const pos of positionsSnapshot) {
      if (targetPosIds && !targetPosIds.has(pos.id)) {
        continue;
      }

      if (!card.dryRun) {
        this.posCheckCache.set(pos.id, Date.now());
      }

      if (pos.status === 'SELL_RETRY_PENDING' && !card.dryRun) {
        const retried = await this._placeSellLimitForPosition(card, pos);
        if (retried) changed = true;
        continue;
      }

      if (card.dryRun) {
        if (livePrice >= pos.sellLimitPrice) {
          this._recordCompletedTrade(card, pos, pos.sellLimitPrice, pos.quantity * pos.sellLimitPrice, pos.quantity);
          resolvedIds.add(pos.id);
          changed = true;
        }
        continue;
      }

      try {
        const orderInfo = await this.mexcClient.getOrder(card.symbol, pos.sellOrderId);
        if (orderInfo && orderInfo.status === 'FILLED') {
          const execQty = parseFloat(orderInfo.executedQty || pos.quantity);
          const cumQuote = parseFloat(orderInfo.cummulativeQuoteQty || 0);
          const sellPrice = execQty > 0 && cumQuote > 0 ? cumQuote / execQty : pos.sellLimitPrice;
          const receivedUsdt = cumQuote > 0 ? cumQuote : execQty * sellPrice;
          this._recordCompletedTrade(card, pos, sellPrice, receivedUsdt, execQty);
          resolvedIds.add(pos.id);
          changed = true;
          continue;
        }

        if (orderInfo && (orderInfo.status === 'CANCELED' || orderInfo.status === 'EXPIRED' || orderInfo.status === 'REJECTED')) {
          this.log(
            `Sell Limit #${pos.sellOrderId} (${card.symbol}) was ${orderInfo.status} on MEXC.`,
            'warning',
            card.symbol
          );
          resolvedIds.add(pos.id);
          changed = true;
          continue;
        }
      } catch (err) {
        const msg = err.message || '';
        if (msg.includes('Access Denied') || msg.includes('WAF') || msg.includes('403') || msg.includes('429')) {
          this._triggerWafCooldown(msg);
        } else {
          this.log(`Error checking Sell Limit #${pos.sellOrderId}: ${msg}`, 'warning', card.symbol);
        }
      }
    }

    if (resolvedIds.size > 0) {
      card.openPositions = card.openPositions.filter((p) => !resolvedIds.has(p.id));
    }
    return changed;
  }

  _recordCompletedTrade(card, pos, sellPrice, receivedUsdt, soldQty = pos.quantity) {
    const effectiveSoldQty = Number.isFinite(soldQty) && soldQty > 0 ? soldQty : pos.quantity;
    const impliedBoughtQty = pos.buyPrice > 0 ? pos.investedUsdt / pos.buyPrice : effectiveSoldQty;
    const totalBoughtQty = Number.isFinite(pos.boughtQty) && pos.boughtQty > 0 ? pos.boughtQty : impliedBoughtQty;

    // If exchange baseSizePrecision floored the Sell Limit qty (e.g. TAOUSDT bought 0.029, sold 0.02),
    // compute profit against the proportional cost basis of ONLY the sold qty instead of full buy cost.
    const isPartialStepSell = totalBoughtQty > effectiveSoldQty * 1.005;
    const soldCostUsdt = isPartialStepSell
      ? pos.investedUsdt * (effectiveSoldQty / totalBoughtQty)
      : pos.investedUsdt;

    const profitUsdt = receivedUsdt - soldCostUsdt;
    const profitPct = soldCostUsdt > 0 ? (profitUsdt / soldCostUsdt) * 100 : card.takeProfitPct;

    const trade = {
      id: `trade_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      symbol: card.symbol,
      buyOrderId: pos.buyOrderId,
      sellOrderId: pos.sellOrderId,
      buyPrice: pos.buyPrice,
      sellPrice,
      quantity: effectiveSoldQty,
      investedUsdt: parseFloat(soldCostUsdt.toFixed(4)),
      receivedUsdt,
      unsoldDustQty: isPartialStepSell ? parseFloat((totalBoughtQty - effectiveSoldQty).toFixed(6)) : 0,
      profitUsdt: parseFloat(profitUsdt.toFixed(4)),
      profitPct: parseFloat(profitPct.toFixed(3)),
      boughtAt: pos.boughtAt,
      soldAt: new Date().toISOString(),
      dryRun: card.dryRun
    };

    card.completedTrades.unshift(trade);
    if (card.completedTrades.length > 200) {
      card.completedTrades = card.completedTrades.slice(0, 200);
    }
    card.totalTradesCompleted = (card.totalTradesCompleted || 0) + 1;
    card.totalProfitUsdt = parseFloat(((card.totalProfitUsdt || 0) + profitUsdt).toFixed(4));

    // Update referencePrice upward to sellPrice so next buy still requires a full priceDecreasePct% drop
    if (sellPrice > card.referencePrice) {
      card.referencePrice = sellPrice;
      card.localLowPrice = sellPrice;
    }
    card.nextBuyTriggerPrice = this._computeNextBuyTrigger(card);

    this.log(
      `💰 [TAKE PROFIT HIT] ${card.symbol} Sell Limit #${pos.sellOrderId} filled at $${sellPrice.toFixed(4)} | Profit: +$${profitUsdt.toFixed(4)} USDT (+${profitPct.toFixed(2)}%)`,
      'success',
      card.symbol
    );
  }

  _logGuardedSkip(card, message) {
    const now = Date.now();
    const last = this.lastGuardLogByCard.get(card.id) || 0;
    if (now - last >= 30000) {
      this.lastGuardLogByCard.set(card.id, now);
      this.log(message, 'info', card.symbol);
    }
  }

  async _executeBuyAndPlaceSellLimit(card, currentPrice, cachedDepth = null) {
    if (!card.dryRun && !this.mexcClient.hasCredentials()) {
      card.lastError = 'MEXC API credentials not connected.';
      this.log(`Skipped ${card.symbol} buy: MEXC API credentials missing.`, 'warning', card.symbol);
      return false;
    }

    const decFactor = 1 - card.priceDecreasePct / 100;
    const lowestOpen = this._getLowestOpenBuyPrice(card);
    const maxBySpacing = lowestOpen !== null ? lowestOpen * decFactor : Infinity;
    const maxAllowedBuy = Math.min(card.nextBuyTriggerPrice, maxBySpacing);

    if (currentPrice > maxAllowedBuy) {
      this._logGuardedSkip(
        card,
        `🛡️ [SPACING GUARD] Skipped ${card.symbol} buy @ $${currentPrice}: must be <= $${maxAllowedBuy.toFixed(4)}${lowestOpen !== null ? ` (-${card.priceDecreasePct}% below lowest open $${lowestOpen})` : ''}.`
      );
      return false;
    }

    // Verify real live Order Book Ask & VWAP before firing Market Buy (blocks wide-spread bad fills)
    let depthForCheck = cachedDepth;
    if (!card.dryRun) {
      try {
        depthForCheck = await this.mexcClient.getDepth(card.symbol, 20);
      } catch (depthErr) {
        this._logGuardedSkip(card, `⚠️ [DEPTH GUARD] Skipped ${card.symbol} buy: failed live depth check (${depthErr.message}).`);
        return false;
      }
    }

    if (depthForCheck && Array.isArray(depthForCheck.asks) && depthForCheck.asks.length > 0) {
      const fillEst = estimateMarketBuyFillPrice(depthForCheck, card.investmentUsdt);
      if (fillEst.bestAsk <= 0 || fillEst.insufficientDepth) {
        this._logGuardedSkip(card, `🛡️ [LIQUIDITY GUARD] Skipped ${card.symbol} buy: insufficient ask liquidity for $${card.investmentUsdt} USDT.`);
        return false;
      }
      if (fillEst.estimatedFillPrice > maxAllowedBuy || fillEst.bestAsk > maxAllowedBuy) {
        this._logGuardedSkip(
          card,
          `🛡️ [ASK / SPREAD GUARD] Skipped ${card.symbol} buy: live Ask $${fillEst.bestAsk} (est. fill $${fillEst.estimatedFillPrice.toFixed(4)}) > max allowed $${maxAllowedBuy.toFixed(4)}.`
        );
        return false;
      }
    }

    const rsiTf = normalizeRsiTimeframe(card.rsiTimeframe) || '4h';
    this.log(
      `🎯 [BUY SIGNAL MATCHED] ${card.symbol} @ $${currentPrice} (<= $${card.nextBuyTriggerPrice.toFixed(4)}, -${card.priceDecreasePct}%) | OBI: ${card.currentObiPct}% (>= ${card.targetObiPct}%) | ${rsiTf} RSI: ${card.currentRsi4h} (<= ${card.targetRsi4h})`,
      'info',
      card.symbol
    );

    if (card.dryRun) {
      const buyPrice = currentPrice;
      const qty = card.investmentUsdt / buyPrice;
      const sellLimitPrice = parseFloat((buyPrice * (1 + card.takeProfitPct / 100)).toFixed(6));
      const pos = {
        id: `pos_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        buyOrderId: `dry_buy_${Date.now()}`,
        sellOrderId: `dry_sell_${Date.now()}`,
        buyPrice,
        sellLimitPrice,
        quantity: parseFloat(qty.toFixed(6)),
        investedUsdt: card.investmentUsdt,
        expectedProfitUsdt: parseFloat(((card.investmentUsdt * card.takeProfitPct) / 100).toFixed(4)),
        status: 'SELL_LIMIT_PLACED',
        boughtAt: new Date().toISOString()
      };

      card.openPositions.unshift(pos);
      card.referencePrice = buyPrice;
      card.localLowPrice = buyPrice;
      card.nextBuyTriggerPrice = this._computeNextBuyTrigger(card);
      card.lastError = null;
      this.lastBuyAtByCard.set(card.id, Date.now());

      this.log(
        `🧪 [SIM BUY + SELL LIMIT] Bought ${pos.quantity} ${card.symbol} @ $${buyPrice} -> Sell Limit set @ $${sellLimitPrice} (+${card.takeProfitPct}%). Next buy trigger: <= $${card.nextBuyTriggerPrice.toFixed(4)}`,
        'success',
        card.symbol
      );
      return true;
    }

    try {
      const buyRes = await this.mexcClient.placeOrder({
        symbol: card.symbol,
        side: 'BUY',
        type: 'MARKET',
        quoteOrderQty: card.investmentUsdt.toFixed(2)
      });

      if (!buyRes || !buyRes.orderId) {
        throw new Error('MEXC returned no orderId for Market Buy.');
      }

      let execQty = parseFloat(buyRes.executedQty || 0);
      let cumQuote = parseFloat(buyRes.cummulativeQuoteQty || 0);

      if (execQty <= 0) {
        await new Promise((r) => setTimeout(r, 350));
        try {
          const fillInfo = await this.mexcClient.getOrder(card.symbol, buyRes.orderId);
          execQty = parseFloat(fillInfo.executedQty || 0);
          cumQuote = parseFloat(fillInfo.cummulativeQuoteQty || 0);
        } catch (_) {}
      }

      const buyPrice = execQty > 0 && cumQuote > 0 ? cumQuote / execQty : currentPrice;
      const boughtQty = execQty > 0 ? execQty : card.investmentUsdt / buyPrice;
      const spentUsdt = cumQuote > 0 ? cumQuote : card.investmentUsdt;

      // Immediately lock referencePrice to buyPrice so next buy cannot fire at this same level
      card.referencePrice = buyPrice;
      card.localLowPrice = buyPrice;
      card.lastError = null;
      this.lastBuyAtByCard.set(card.id, Date.now());

      const rules = await this.mexcClient.getSymbolRules(card.symbol);
      const rawSellPrice = buyPrice * (1 + card.takeProfitPct / 100);
      const sellLimitPrice = parseFloat(this.mexcClient.formatPrice(rawSellPrice, rules.quotePrecision));

      const pos = {
        id: `pos_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        buyOrderId: buyRes.orderId,
        sellOrderId: null,
        buyPrice,
        sellLimitPrice,
        quantity: boughtQty,
        boughtQty,
        investedUsdt: spentUsdt,
        expectedProfitUsdt: parseFloat(((spentUsdt * card.takeProfitPct) / 100).toFixed(4)),
        status: 'SELL_RETRY_PENDING',
        boughtAt: new Date().toISOString()
      };

      this.log(
        `✅ [MARKET BUY FILLED] ${card.symbol} #${buyRes.orderId} | Qty: ${boughtQty} @ $${buyPrice.toFixed(4)} ($${spentUsdt.toFixed(2)} USDT). Placing Sell Limit...`,
        'success',
        card.symbol
      );

      await this._placeSellLimitForPosition(card, pos, rules);
      card.openPositions.unshift(pos);
      card.nextBuyTriggerPrice = this._computeNextBuyTrigger(card);
      return true;
    } catch (err) {
      card.lastError = err.message;
      this.log(`❌ [BUY FAILED] ${card.symbol}: ${err.message}`, 'error', card.symbol);
      return true;
    }
  }

  async _placeSellLimitForPosition(card, pos, cachedRules = null) {
    try {
      const rules = cachedRules || (await this.mexcClient.getSymbolRules(card.symbol));
      const baseAsset = (rules.baseAsset || card.symbol.replace(/USDT$/, '')).toUpperCase();

      let targetQty = pos.boughtQty || pos.quantity;
      try {
        const balances = await this.mexcClient.getBalances();
        const bal = balances.find((b) => b.asset.toUpperCase() === baseAsset);
        if (bal && bal.free > 0) {
          targetQty = Math.min(targetQty, bal.free);
        }
      } catch (_) {}

      const formattedPrice = this.mexcClient.formatPrice(pos.sellLimitPrice, rules.quotePrecision);
      const candidateSteps = [
        this.mexcClient.floorQuantity(targetQty, rules.baseAssetPrecision, rules.baseSizePrecision),
        this.mexcClient.floorQuantity(targetQty * 0.999, rules.baseAssetPrecision, rules.baseSizePrecision),
        this.mexcClient.floorQuantity(targetQty * 0.998, Math.min(4, rules.baseAssetPrecision), 0),
        Math.floor(targetQty * 0.998 * 100) / 100,
        Math.floor(targetQty * 0.998 * 10) / 10
      ].filter((q, idx, arr) => q > 0 && arr.indexOf(q) === idx);

      for (const qty of candidateSteps) {
        try {
          const sellRes = await this.mexcClient.placeOrder({
            symbol: card.symbol,
            side: 'SELL',
            type: 'LIMIT',
            quantity: qty,
            price: formattedPrice
          });
          if (sellRes && sellRes.orderId) {
            pos.sellOrderId = sellRes.orderId;
            pos.boughtQty = pos.boughtQty || targetQty;
            pos.quantity = qty;
            pos.status = 'SELL_LIMIT_PLACED';
            if (targetQty > qty * 1.05) {
              this.log(
                `ℹ️ [STEP PRECISION DUST] ${card.symbol}: MEXC stepSize (${rules.baseSizePrecision || rules.baseAssetPrecision}) sold ${qty} of ${targetQty.toFixed(6)} ${baseAsset} (leftover ${(targetQty - qty).toFixed(6)} ${baseAsset} stays in spot wallet).`,
                'warning',
                card.symbol
              );
            }
            this.log(
              `📌 [SELL LIMIT SET] ${card.symbol} #${sellRes.orderId} | Sell ${qty} @ $${formattedPrice} (+${card.takeProfitPct}%). Next buy waits for <= $${card.nextBuyTriggerPrice.toFixed(4)}`,
              'success',
              card.symbol
            );
            return true;
          }
        } catch (sellErr) {
          const msg = sellErr.message || '';
          if (msg.includes('quantity scale') || msg.includes('step') || msg.includes('400')) {
            continue;
          }
          throw sellErr;
        }
      }

      pos.status = 'SELL_RETRY_PENDING';
      this.log(`⚠️ [SELL LIMIT RETRY SCHEDULED] ${card.symbol}: could not place sell limit yet, will retry on next tick.`, 'warning', card.symbol);
      return false;
    } catch (err) {
      pos.status = 'SELL_RETRY_PENDING';
      this.log(`⚠️ [SELL LIMIT ERROR] ${card.symbol}: ${err.message} — retrying on next tick.`, 'warning', card.symbol);
      return false;
    }
  }
}

module.exports = MexcDipGridEngine;
