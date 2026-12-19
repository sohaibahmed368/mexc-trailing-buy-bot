import React, { useState } from 'react';
import { PlusCircle } from 'lucide-react';
import type { RsiTimeframe } from '../types';

interface CreateCardFormProps {
  availableSymbols: string[];
  hasCredentials: boolean;
  onCreate: (payload: {
    symbol: string;
    investmentUsdt: number;
    priceDecreasePct: number;
    upTrailPct: number;
    targetObiPct: number;
    targetRsi4h: number;
    rsiTimeframe: RsiTimeframe;
    takeProfitPct: number;
    dryRun: boolean;
  }) => Promise<void>;
}

const QUICK_PAIRS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'SUIUSDT', 'LINKUSDT', 'HYPEUSDT'];
const RSI_TIMEFRAMES: RsiTimeframe[] = ['15m', '1h', '2h', '3h', '4h'];

export default function CreateCardForm({ availableSymbols, hasCredentials, onCreate }: CreateCardFormProps) {
  const [symbol, setSymbol] = useState('BTCUSDT');
  const [investmentUsdt, setInvestmentUsdt] = useState('10');
  const [priceDecreasePct, setPriceDecreasePct] = useState('0.5');
  const [upTrailPct, setUpTrailPct] = useState('1.0');
  const [targetObiPct, setTargetObiPct] = useState('60');
  const [targetRsi4h, setTargetRsi4h] = useState('40');
  const [rsiTimeframe, setRsiTimeframe] = useState<RsiTimeframe>('4h');
  const [takeProfitPct, setTakeProfitPct] = useState('0.6');
  const [dryRun, setDryRun] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const symbolList = Array.from(new Set([...QUICK_PAIRS, ...availableSymbols]));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!dryRun && !hasCredentials) {
      setError('Connect MEXC API keys first, or enable Simulation Mode.');
      return;
    }

    setSubmitting(true);
    try {
      await onCreate({
        symbol: symbol.trim().toUpperCase(),
        investmentUsdt: parseFloat(investmentUsdt),
        priceDecreasePct: parseFloat(priceDecreasePct),
        upTrailPct: parseFloat(upTrailPct),
        targetObiPct: parseFloat(targetObiPct),
        targetRsi4h: parseFloat(targetRsi4h),
        rsiTimeframe,
        takeProfitPct: parseFloat(takeProfitPct),
        dryRun
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create trade card.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <PlusCircle size={17} color="#10b981" /> Create Trade Card
        </span>
        <button
          type="button"
          className={`badge ${dryRun ? 'badge-sim' : 'badge-live'}`}
          style={{ cursor: 'pointer' }}
          onClick={() => setDryRun(!dryRun)}
        >
          {dryRun ? 'Simulation' : 'Live MEXC'}
        </button>
      </div>

      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
        <div className="pill-row">
          {QUICK_PAIRS.map((pair) => (
            <button
              key={pair}
              type="button"
              className={`coin-pill ${symbol === pair ? 'active' : ''}`}
              onClick={() => setSymbol(pair)}
            >
              {pair.replace('USDT', '')}
            </button>
          ))}
        </div>

        <div className="field">
          <label>Coin / Pair</label>
          <input
            className="input"
            list="mexc-pairs"
            value={symbol}
            onChange={(e) => setSymbol(e.target.value.toUpperCase())}
            placeholder="BTCUSDT"
            required
          />
          <datalist id="mexc-pairs">
            {symbolList.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </div>

        <div className="row-2">
          <div className="field">
            <label>Investment / Trade (USDT)</label>
            <input
              className="input"
              type="number"
              step="0.01"
              min="1"
              value={investmentUsdt}
              onChange={(e) => setInvestmentUsdt(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label>Price Decrease Rule (%)</label>
            <input
              className="input"
              type="number"
              step="0.05"
              min="0.05"
              max="95"
              value={priceDecreasePct}
              onChange={(e) => setPriceDecreasePct(e.target.value)}
              required
            />
          </div>
        </div>

        <div className="row-2">
          <div className="field">
            <label>OB Index Min (%)</label>
            <input
              className="input"
              type="number"
              step="0.5"
              min="0"
              max="100"
              value={targetObiPct}
              onChange={(e) => setTargetObiPct(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label>{rsiTimeframe} RSI Max</label>
            <input
              className="input"
              type="number"
              step="0.5"
              min="0"
              max="100"
              value={targetRsi4h}
              onChange={(e) => setTargetRsi4h(e.target.value)}
              required
            />
          </div>
        </div>

        <div className="field">
          <label>RSI Candle Timeframe</label>
          <div className="pill-row">
            {RSI_TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                className={`coin-pill ${rsiTimeframe === tf ? 'active' : ''}`}
                onClick={() => setRsiTimeframe(tf)}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>

        <div className="row-2">
          <div className="field">
            <label>Sell Limit Take Profit (%)</label>
            <input
              className="input"
              type="number"
              step="0.05"
              min="0.05"
              max="500"
              value={takeProfitPct}
              onChange={(e) => setTakeProfitPct(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label>Upward Trail Step (%)</label>
            <input
              className="input"
              type="number"
              step="0.1"
              min="0.1"
              max="50"
              value={upTrailPct}
              onChange={(e) => setUpTrailPct(e.target.value)}
              required
            />
          </div>
        </div>

        {error && <div className="alert-err">{error}</div>}

        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting ? 'Starting Card...' : 'Start Trade Card'}
        </button>
      </form>
    </div>
  );
}
