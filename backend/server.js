process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]:', err ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]:', reason ? reason.message || reason : reason);
});

const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const compression = require('compression');
const fs = require('fs');
const path = require('path');
const MexcClient = require('./mexc-client');
const MexcDipGridEngine = require('./bot-engine');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: { origin: '*', methods: ['GET', 'POST', 'PATCH', 'DELETE'] }
});

app.use(compression());
app.use(cors());
app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

const PORT = process.env.PORT || 8100;
const configDir = path.join(__dirname, 'config');
const credentialsPath = path.join(configDir, 'credentials.json');
if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });

const mexcClient = new MexcClient();
const engine = new MexcDipGridEngine(mexcClient, io);

let savedConfig = { apiKey: '', secretKey: '', saveToDisk: false };

if (process.env.MEXC_API_KEY && process.env.MEXC_SECRET_KEY) {
  savedConfig = {
    apiKey: process.env.MEXC_API_KEY,
    secretKey: process.env.MEXC_SECRET_KEY,
    saveToDisk: false
  };
  mexcClient.setCredentials(savedConfig.apiKey, savedConfig.secretKey);
  engine.log('MEXC API credentials loaded from environment variables.', 'success');
} else if (fs.existsSync(credentialsPath)) {
  try {
    savedConfig = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
    if (savedConfig.apiKey && savedConfig.secretKey) {
      mexcClient.setCredentials(savedConfig.apiKey, savedConfig.secretKey);
      engine.log('MEXC API credentials loaded from local config.', 'success');
    }
  } catch (err) {
    engine.log(`Failed to load saved credentials: ${err.message}`, 'error');
  }
}

engine.start();

let symbolsCache = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT',
  'SUIUSDT', 'ADAUSDT', 'LINKUSDT', 'DOGEUSDT', 'AVAXUSDT',
  'ONDOUSDT', 'HYPEUSDT', 'PEPEUSDT', 'TRXUSDT', 'NEARUSDT'
];

setTimeout(async () => {
  if (Date.now() < engine.wafCooldownUntil) return;
  try {
    const info = await mexcClient.getExchangeInfo();
    if (info && Array.isArray(info.symbols)) {
      const activeUsdt = info.symbols
        .filter((s) => s.quoteAsset === 'USDT' && ['1', 'ENABLED', 'TRADING', 'online'].includes(String(s.status)))
        .map((s) => s.symbol);
      symbolsCache = Array.from(new Set([...symbolsCache, ...activeUsdt])).sort();
      engine.log(`Loaded ${symbolsCache.length} active MEXC USDT pairs.`, 'success');
    }
  } catch (err) {
    engine.log(`Using fallback symbols list (${err.message}).`, 'info');
  }
}, 20000);

// --- Health & Keep-Alive ---
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    cards: engine.getCards().length,
    lastTickMs: engine.lastTickDurationMs
  });
});

app.get('/api/ping', (req, res) => {
  res.json({ status: 'online', uptimeSeconds: Math.floor(process.uptime()), activeCards: engine.getCards().length });
});

// --- MEXC API Credentials ---
app.get('/api/config', (req, res) => {
  const isEnv = !!(process.env.MEXC_API_KEY && process.env.MEXC_SECRET_KEY);
  const maskedKey = isEnv
    ? '[Environment Variable]'
    : (savedConfig.apiKey
      ? `${savedConfig.apiKey.slice(0, 6)}...${savedConfig.apiKey.slice(-4)}`
      : '');

  res.json({
    hasCredentials: mexcClient.hasCredentials(),
    apiKey: maskedKey,
    saveToDisk: Boolean(savedConfig.saveToDisk),
    pollIntervalMs: engine.pollIntervalMs
  });
});

app.post('/api/config', async (req, res) => {
  const { apiKey, secretKey, saveToDisk } = req.body || {};
  if (!apiKey || !secretKey) {
    return res.status(400).json({ error: 'API Key and Secret Key are required.' });
  }

  try {
    const testClient = new MexcClient(apiKey, secretKey);
    await testClient.testConnection();

    mexcClient.setCredentials(apiKey, secretKey);
    savedConfig = { apiKey, secretKey, saveToDisk: Boolean(saveToDisk) };

    if (savedConfig.saveToDisk) {
      fs.writeFileSync(credentialsPath, JSON.stringify(savedConfig, null, 2), 'utf8');
      engine.log('MEXC API credentials verified and saved to disk.', 'success');
    } else {
      if (fs.existsSync(credentialsPath)) fs.unlinkSync(credentialsPath);
      engine.log('MEXC API credentials verified (memory only).', 'success');
    }

    res.json({ success: true });
  } catch (err) {
    engine.log(`Credentials verification failed: ${err.message}`, 'error');
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/config', (req, res) => {
  mexcClient.setCredentials(null, null);
  savedConfig = { apiKey: '', secretKey: '', saveToDisk: false };
  if (fs.existsSync(credentialsPath)) fs.unlinkSync(credentialsPath);
  engine.log('MEXC API credentials disconnected.', 'warning');
  res.json({ success: true });
});

// --- Symbols & Spot Wallet Balances ---
app.get('/api/symbols', (req, res) => {
  res.json(symbolsCache);
});

app.get('/api/balances', async (req, res) => {
  if (!mexcClient.hasCredentials()) {
    return res.status(400).json({ error: 'MEXC API credentials are not configured.' });
  }

  try {
    const [balances, tickers] = await Promise.all([
      mexcClient.getBalances(),
      mexcClient.getAllTickerPrices().catch(() => [])
    ]);

    const priceMap = new Map();
    if (Array.isArray(tickers)) {
      tickers.forEach((t) => {
        if (t && t.symbol && t.price) priceMap.set(t.symbol, parseFloat(t.price));
      });
    }

    let totalUsdt = 0;
    const enriched = balances.map((b) => {
      const total = b.free + b.locked;
      let price = 0;
      let estUsdtValue = 0;
      if (b.asset === 'USDT' || b.asset === 'USD') {
        price = 1;
        estUsdtValue = total;
      } else {
        const pair = `${b.asset}USDT`;
        if (priceMap.has(pair)) {
          price = priceMap.get(pair);
          estUsdtValue = total * price;
        }
      }
      totalUsdt += estUsdtValue;
      return {
        asset: b.asset,
        free: b.free,
        locked: b.locked,
        price,
        estUsdtValue: parseFloat(estUsdtValue.toFixed(4))
      };
    });

    enriched.sort((a, b) => b.estUsdtValue - a.estUsdtValue);
    res.json({ totalUsdt: parseFloat(totalUsdt.toFixed(2)), balances: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Trade Cards Endpoints ---
app.get('/api/cards', (req, res) => {
  res.json(engine.getCards());
});

// Compatibility alias for deploy-vps.sh health checks
app.get('/api/orders', (req, res) => {
  res.json(engine.getCards());
});

app.post('/api/cards', async (req, res) => {
  try {
    const card = await engine.createCard(req.body || {});
    res.json(card);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/cards/:id/toggle', (req, res) => {
  try {
    const card = engine.toggleCard(req.params.id);
    res.json(card);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.delete('/api/cards/:id', async (req, res) => {
  try {
    const cancelOpen = req.query.cancelOpen === 'true';
    await engine.deleteCard(req.params.id, cancelOpen);
    res.json({ success: true });
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// --- Logs ---
app.get('/api/logs', (req, res) => {
  res.json(engine.getLogs());
});

app.delete('/api/logs', (req, res) => {
  engine.clearLogs();
  res.json({ success: true });
});

// --- Serve Built React Frontend ---
const backendPublicPath = path.join(__dirname, 'public');
const frontendDistPath = path.join(__dirname, '..', 'frontend', 'dist');
const staticPath = fs.existsSync(path.join(frontendDistPath, 'index.html'))
  ? frontendDistPath
  : (fs.existsSync(path.join(backendPublicPath, 'index.html')) ? backendPublicPath : null);

if (staticPath) {
  app.use(express.static(staticPath, { etag: false, maxAge: 0 }));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: `Route ${req.path} not found` });
    }
    res.sendFile(path.join(staticPath, 'index.html'));
  });
} else {
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: `Route ${req.path} not found` });
    }
    res.status(200).send('<!doctype html><html><body><h2>MEXC Dip-Grid Bot Backend Running</h2></body></html>');
  });
}

io.on('connection', (socket) => {
  socket.emit('cards_update', engine.getCards());
  socket.emit('logs_init', engine.getLogs());
});

server.listen(PORT, () => {
  engine.log(`MEXC Dip-Grid Bot Server listening on port ${PORT}`, 'success');
});
