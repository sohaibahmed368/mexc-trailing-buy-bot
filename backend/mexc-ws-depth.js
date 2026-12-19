const tls = require('tls');
const crypto = require('crypto');
const { calculateOrderBookIndex } = require('./indicators');

function readVarint(buf, offset) {
  let res = 0n;
  let shift = 0n;
  while (offset < buf.length) {
    const b = buf[offset++];
    res |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val: Number(res), offset };
    shift += 7n;
  }
  throw new Error('Truncated protobuf varint');
}

function parseProtoFields(buf) {
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    offset = tagRes.offset;
    const fieldNo = tagRes.val >> 3;
    const wireType = tagRes.val & 0x07;
    if (wireType === 0) {
      const v = readVarint(buf, offset);
      offset = v.offset;
      fields.push({ fieldNo, wireType, val: v.val });
    } else if (wireType === 2) {
      const len = readVarint(buf, offset);
      offset = len.offset;
      if (offset + len.val > buf.length) break;
      fields.push({ fieldNo, wireType, val: buf.subarray(offset, offset + len.val) });
      offset += len.val;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}

function decodeLimitDepthProtobuf(buf) {
  const top = parseProtoFields(buf);
  let symbol = '';
  let depthPayload = null;
  for (const f of top) {
    if (f.fieldNo === 3 && f.wireType === 2) symbol = f.val.toString('utf8');
    else if (f.wireType === 2 && f.fieldNo > 10) depthPayload = f.val;
  }
  if (!symbol || !depthPayload) return null;

  const df = parseProtoFields(depthPayload);
  const asks = [];
  const bids = [];
  for (const f of df) {
    if ((f.fieldNo === 1 || f.fieldNo === 2) && f.wireType === 2) {
      let price = 0;
      let qty = 0;
      for (const it of parseProtoFields(f.val)) {
        if (it.fieldNo === 1 && it.wireType === 2) price = parseFloat(it.val.toString('utf8'));
        if (it.fieldNo === 2 && it.wireType === 2) qty = parseFloat(it.val.toString('utf8'));
      }
      if (price > 0 && qty > 0) {
        if (f.fieldNo === 1) asks.push([price, qty]);
        else bids.push([price, qty]);
      }
    }
  }
  return { symbol, asks, bids };
}

function encodeClientFrame(opcode, dataBuf) {
  const payload = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(String(dataBuf), 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.from([0x80 | opcode, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

class MexcWsShard {
  constructor(symbols, onDepth, onWarn) {
    this.symbols = symbols;
    this.onDepth = onDepth;
    this.onWarn = onWarn;
    this.socket = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.closed = false;
    this.upgraded = false;
    this.rxBuf = Buffer.alloc(0);
    this.fragBuf = null;
    this.fragOpcode = 0;
  }

  connect() {
    if (this.closed || this.symbols.length === 0) return;
    this.cleanupSocket();

    this.upgraded = false;
    this.rxBuf = Buffer.alloc(0);
    this.fragBuf = null;

    const sock = tls.connect(443, 'wbs-api.mexc.com', { servername: 'wbs-api.mexc.com' }, () => {
      if (this.closed) {
        sock.destroy();
        return;
      }
      const key = crypto.randomBytes(16).toString('base64');
      sock.write(
        `GET /ws HTTP/1.1\r\n` +
        `Host: wbs-api.mexc.com\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });

    this.socket = sock;

    sock.on('data', (chunk) => {
      this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
      if (!this.upgraded) {
        const idx = this.rxBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headerStr = this.rxBuf.subarray(0, idx).toString('utf8');
        this.rxBuf = this.rxBuf.subarray(idx + 4);
        if (!headerStr.includes('101')) {
          this.scheduleReconnect();
          return;
        }
        this.upgraded = true;
        const params = this.symbols.map((s) => `spot@public.limit.depth.v3.api.pb@${s}@20`);
        sock.write(encodeClientFrame(0x1, JSON.stringify({ method: 'SUBSCRIPTION', params })));
        this.pingTimer = setInterval(() => {
          if (this.socket && this.upgraded && !this.socket.destroyed) {
            try {
              this.socket.write(encodeClientFrame(0x1, JSON.stringify({ method: 'PING' })));
            } catch (_) {}
          }
        }, 20000);
      }
      this.drainFrames();
    });

    sock.on('error', () => {
      this.scheduleReconnect();
    });

    sock.on('close', () => {
      this.scheduleReconnect();
    });
  }

  drainFrames() {
    while (this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0];
      const b1 = this.rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < 4) break;
        payloadLen = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < 10) break;
        payloadLen = Number(this.rxBuf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (this.rxBuf.length < offset + maskBytes + payloadLen) break;

      let payload = this.rxBuf.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
      if (masked) {
        const maskKey = this.rxBuf.subarray(offset, offset + 4);
        const out = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ maskKey[i % 4];
        payload = out;
      }
      this.rxBuf = this.rxBuf.subarray(offset + maskBytes + payloadLen);

      if (opcode === 0x9) {
        // Ping -> Pong
        if (this.socket && !this.socket.destroyed) {
          this.socket.write(encodeClientFrame(0xA, payload));
        }
        continue;
      }
      if (opcode === 0xA) continue; // Pong
      if (opcode === 0x8) {
        this.scheduleReconnect();
        return;
      }

      let fullPayload = payload;
      let finalOpcode = opcode;
      if (opcode === 0x0) {
        if (!this.fragBuf) continue;
        this.fragBuf = Buffer.concat([this.fragBuf, payload]);
        if (!fin) continue;
        fullPayload = this.fragBuf;
        finalOpcode = this.fragOpcode;
        this.fragBuf = null;
      } else if (!fin) {
        this.fragBuf = Buffer.from(payload);
        this.fragOpcode = opcode;
        continue;
      }

      if (finalOpcode === 0x2) {
        try {
          const decoded = decodeLimitDepthProtobuf(fullPayload);
          if (decoded && decoded.bids.length > 0 && decoded.asks.length > 0) {
            this.onDepth(decoded.symbol, decoded);
          }
        } catch (_) {}
      } else if (finalOpcode === 0x1) {
        const txt = fullPayload.toString('utf8');
        if (txt.includes('Not Subscribed') && this.onWarn) {
          this.onWarn(txt);
        }
      }
    }
  }

  cleanupSocket() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.removeAllListeners();
        this.socket.destroy();
      } catch (_) {}
      this.socket = null;
    }
  }

  scheduleReconnect() {
    this.cleanupSocket();
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 3000);
  }

  destroy() {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
  }
}

class MexcWsDepthManager {
  constructor(onWarn = null) {
    this.onWarn = onWarn;
    this.shards = [];
    this.currentSymbolsKey = '';
    this.latestObi = new Map(); // symbol -> { obiPct, bidUsd, askUsd, bestBid, bestAsk, fetchedAt }
    this.maxPerShard = 25; // MEXC limit is 30 channels per WS connection
  }

  syncSymbols(symbols) {
    const clean = Array.from(new Set((symbols || []).map((s) => String(s).toUpperCase().trim()).filter(Boolean))).sort();
    const key = clean.join(',');
    if (key === this.currentSymbolsKey) return;
    this.currentSymbolsKey = key;

    this.stop();
    for (let i = 0; i < clean.length; i += this.maxPerShard) {
      const batch = clean.slice(i, i + this.maxPerShard);
      const shard = new MexcWsShard(
        batch,
        (sym, depth) => {
          const obi = calculateOrderBookIndex(depth);
          this.latestObi.set(sym, { ...obi, fetchedAt: Date.now(), source: 'ws' });
        },
        this.onWarn
      );
      this.shards.push(shard);
      shard.connect();
    }
  }

  getFreshObi(symbol, maxAgeMs = 15000) {
    const entry = this.latestObi.get(symbol);
    if (!entry) return null;
    if (Date.now() - entry.fetchedAt > maxAgeMs) return null;
    return entry;
  }

  stop() {
    for (const s of this.shards) s.destroy();
    this.shards = [];
  }
}

module.exports = {
  MexcWsDepthManager,
  decodeLimitDepthProtobuf
};
