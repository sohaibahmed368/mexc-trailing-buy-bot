const crypto = require('crypto');
const https = require('https');
const axios = require('axios');

const keepAliveAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 6,
  keepAliveMsecs: 30000
});

/**
 * Clean MEXC Spot API v3 Client.
 * Handles HMAC-SHA256 signing, server time synchronization, symbol normalization,
 * exchange precision formatting, market data, and spot order execution.
 */
class MexcClient {
  constructor(apiKey = null, secretKey = null) {
    this.apiKey = apiKey;
    this.secretKey = secretKey;
    this.baseUrl = 'https://api.mexc.com';
    this.timeOffset = 0;
    this.timeOffsetSynced = false;
    this.symbolRulesCache = new Map();
  }

  setCredentials(apiKey, secretKey) {
    this.apiKey = apiKey || null;
    this.secretKey = secretKey || null;
  }

  hasCredentials() {
    return !!(this.apiKey && this.secretKey);
  }

  normalizeSymbol(symbol) {
    if (!symbol) return '';
    const sym = String(symbol).toUpperCase().trim();
    if (sym === 'NIKEONUSDT' || sym === 'NIKEXUSDT' || sym === 'NIKEUSDT' || sym === 'NIKE' || sym === 'NKEUSDT') return 'NKEONUSDT';
    if (sym === 'PAXGUSDT' || sym === 'PAXG') return 'GOLD(PAXG)USDT';
    if (sym === 'XAUTUSDT' || sym === 'XAUT') return 'GOLD(XAUT)USDT';
    if (sym === 'USOONUSDT' || sym === 'USOON') return 'OIL(USOON)USDT';
    return sym;
  }

  async syncTimeOffset() {
    try {
      const response = await axios.get(`${this.baseUrl}/api/v3/time`, { timeout: 5000 });
      if (response.data && response.data.serverTime) {
        this.timeOffset = response.data.serverTime - Date.now();
      }
    } catch (_) {
      // Keep existing offset if time sync fails transiently
    }
  }

  async _request(method, endpoint, params = {}, isPrivate = false) {
    const url = `${this.baseUrl}${endpoint}`;
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9'
    };

    const queryParams = { ...params };

    if (!isPrivate) {
      try {
        const response = await axios({
          method,
          url,
          params: queryParams,
          headers,
          httpsAgent: keepAliveAgent,
          timeout: 10000
        });
        return response.data;
      } catch (error) {
        const msg = this._extractErrorMessage(error);
        throw new Error(`MEXC Public API Error: ${msg}`);
      }
    }

    if (!this.hasCredentials()) {
      throw new Error('MEXC API Key or Secret Key is not configured.');
    }

    headers['X-MEXC-APIKEY'] = this.apiKey;
    if (!this.timeOffsetSynced) {
      this.timeOffsetSynced = true;
      await this.syncTimeOffset();
    }

    const buildSignedUrl = (qParams) => {
      const sortedKeys = Object.keys(qParams).sort();
      const urlParams = new URLSearchParams();
      sortedKeys.forEach((key) => {
        if (qParams[key] !== undefined && qParams[key] !== null) {
          urlParams.append(key, String(qParams[key]));
        }
      });
      const queryString = urlParams.toString();
      const signature = crypto
        .createHmac('sha256', this.secretKey)
        .update(queryString)
        .digest('hex');
      urlParams.append('signature', signature);
      return `${url}?${urlParams.toString()}`;
    };

    queryParams.timestamp = Date.now() + (this.timeOffset || 0);
    queryParams.recvWindow = 60000;

    try {
      const response = await axios({
        method,
        url: buildSignedUrl(queryParams),
        headers,
        data: {},
        httpsAgent: keepAliveAgent,
        timeout: 10000
      });
      return response.data;
    } catch (error) {
      const msg = this._extractErrorMessage(error);
      if (msg.includes('700003') || msg.includes('recvWindow')) {
        await this.syncTimeOffset();
        queryParams.timestamp = Date.now() + (this.timeOffset || 0);
        const retryRes = await axios({
          method,
          url: buildSignedUrl(queryParams),
          headers,
          data: {},
          httpsAgent: keepAliveAgent,
          timeout: 10000
        });
        return retryRes.data;
      }
      throw new Error(`MEXC API Error: ${msg}`);
    }
  }

  _extractErrorMessage(error) {
    if (error.response && error.response.data) {
      if (typeof error.response.data === 'string') {
        return error.response.data.includes('Access Denied')
          ? 'MEXC WAF Rate Limit / Access Denied'
          : error.response.data;
      }
      return JSON.stringify(error.response.data);
    }
    return error.message || 'Unknown MEXC error';
  }

  // --- Public Market Data ---

  async getTickerPrice(symbol) {
    const sym = this.normalizeSymbol(symbol);
    const data = await this._request('GET', '/api/v3/ticker/price', { symbol: sym }, false);
    return parseFloat(data.price);
  }

  async getAllTickerPrices() {
    return await this._request('GET', '/api/v3/ticker/price', {}, false);
  }

  async getExchangeInfo(symbol = null) {
    const params = symbol ? { symbol: this.normalizeSymbol(symbol) } : {};
    return await this._request('GET', '/api/v3/exchangeInfo', params, false);
  }

  async getSymbolRules(symbol) {
    const sym = this.normalizeSymbol(symbol);
    if (this.symbolRulesCache.has(sym)) {
      return this.symbolRulesCache.get(sym);
    }

    try {
      const info = await this.getExchangeInfo(sym);
      const entry = info && Array.isArray(info.symbols)
        ? info.symbols.find((s) => s.symbol === sym)
        : null;

      if (entry) {
        const rules = {
          symbol: sym,
          baseAsset: entry.baseAsset,
          quoteAsset: entry.quoteAsset,
          baseAssetPrecision: Number.isFinite(Number(entry.baseAssetPrecision)) ? Number(entry.baseAssetPrecision) : 6,
          quotePrecision: Number.isFinite(Number(entry.quotePrecision)) ? Number(entry.quotePrecision) : 4,
          quoteAmountPrecision: parseFloat(entry.quoteAmountPrecision || '1'),
          baseSizePrecision: parseFloat(entry.baseSizePrecision || '0')
        };
        this.symbolRulesCache.set(sym, rules);
        return rules;
      }
    } catch (_) {
      // Fallback safely below
    }

    return {
      symbol: sym,
      baseAsset: sym.replace(/USDT$/, ''),
      quoteAsset: 'USDT',
      baseAssetPrecision: 6,
      quotePrecision: 4,
      quoteAmountPrecision: 1,
      baseSizePrecision: 0
    };
  }

  formatPrice(price, quotePrecision = 4) {
    const factor = Math.pow(10, Math.max(0, Math.min(8, quotePrecision)));
    return (Math.round(price * factor) / factor).toFixed(Math.max(0, Math.min(8, quotePrecision)));
  }

  floorQuantity(quantity, precision = 6, baseSizePrecision = 0) {
    if (baseSizePrecision > 0) {
      const steps = Math.floor(quantity / baseSizePrecision);
      const stepped = steps * baseSizePrecision;
      const decimals = (String(baseSizePrecision).split('.')[1] || '').length;
      return parseFloat(stepped.toFixed(decimals));
    }
    const factor = Math.pow(10, Math.max(0, Math.min(8, precision)));
    return Math.floor(quantity * factor) / factor;
  }

  async getDepth(symbol, limit = 100) {
    const sym = this.normalizeSymbol(symbol);
    return await this._request('GET', '/api/v3/depth', { symbol: sym, limit }, false);
  }

  async getKlines(symbol, interval = '4h', limit = 100) {
    const sym = this.normalizeSymbol(symbol);
    return await this._request('GET', '/api/v3/klines', { symbol: sym, interval, limit }, false);
  }

  // --- Private Account & Trading Endpoints ---

  async testConnection() {
    await this.getBalances();
    return true;
  }

  async getBalances() {
    const data = await this._request('GET', '/api/v3/account', {}, true);
    if (data && Array.isArray(data.balances)) {
      return data.balances
        .map((b) => ({
          asset: b.asset,
          free: parseFloat(b.free),
          locked: parseFloat(b.locked)
        }))
        .filter((b) => b.free > 0 || b.locked > 0);
    }
    return [];
  }

  async placeOrder({ symbol, side, type, quantity, quoteOrderQty, price }) {
    const sym = this.normalizeSymbol(symbol);
    const upperSide = side.toUpperCase();
    const upperType = type.toUpperCase();

    const params = {
      symbol: sym,
      side: upperSide,
      type: upperType
    };

    if (upperType === 'MARKET') {
      if (upperSide === 'BUY') {
        if (quoteOrderQty) {
          params.quoteOrderQty = quoteOrderQty;
        } else if (quantity) {
          params.quantity = quantity;
        } else {
          throw new Error('MARKET BUY requires quoteOrderQty or quantity.');
        }
      } else {
        if (!quantity) throw new Error('MARKET SELL requires quantity.');
        params.quantity = quantity;
      }
    } else if (upperType === 'LIMIT') {
      if (!quantity || !price) {
        throw new Error('LIMIT order requires both quantity and price.');
      }
      params.quantity = quantity;
      params.price = price;
      params.timeInForce = 'GTC';
    }

    return await this._request('POST', '/api/v3/order', params, true);
  }

  async getOrder(symbol, orderId) {
    const sym = this.normalizeSymbol(symbol);
    return await this._request('GET', '/api/v3/order', { symbol: sym, orderId }, true);
  }

  async cancelOrder(symbol, orderId) {
    const sym = this.normalizeSymbol(symbol);
    return await this._request('DELETE', '/api/v3/order', { symbol: sym, orderId }, true);
  }

  async getOpenOrders(symbol) {
    const sym = this.normalizeSymbol(symbol);
    return await this._request('GET', '/api/v3/openOrders', { symbol: sym }, true);
  }

  async getMyTrades(symbol, limit = 500) {
    const sym = this.normalizeSymbol(symbol);
    return await this._request('GET', '/api/v3/myTrades', { symbol: sym, limit }, true);
  }
}

module.exports = MexcClient;
