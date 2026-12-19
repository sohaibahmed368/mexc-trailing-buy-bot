import { memo } from 'react';
import { Pause, Play, Trash2 } from 'lucide-react';
import type { BotCard } from '../types';

interface TradeCardItemProps {
  card: BotCard;
  onToggle: (id: string) => void;
  onDelete: (id: string, cancelOpen: boolean) => void;
}

function fmtPrice(val: number) {
  if (!Number.isFinite(val)) return '-';
  if (val >= 1000) return val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (val >= 1) return val.toFixed(4);
  return val.toFixed(6);
}

function TradeCardItem({ card, onToggle, onDelete }: TradeCardItemProps) {
  const dropDonePct = card.referencePrice > 0
    ? ((card.referencePrice - card.currentPrice) / card.referencePrice) * 100
    : 0;

  return (
    <div className={`trade-card ${card.active ? '' : 'paused'}`}>
      {/* Top Header */}
      <div className="card-top">
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '1.08rem' }}>{card.symbol}</strong>
          <span className={`badge ${card.dryRun ? 'badge-sim' : 'badge-live'}`}>
            {card.dryRun ? 'SIM' : 'LIVE'}
          </span>
          {!card.active && <span className="badge badge-paused">PAUSED</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <span className="mono" style={{ fontSize: '0.84rem', fontWeight: 700, color: '#34d399' }}>
            +${(card.totalProfitUsdt || 0).toFixed(4)}
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onToggle(card.id)} title={card.active ? 'Pause' : 'Resume'}>
            {card.active ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={() => {
              const hasOpen = card.openPositions.length > 0 && !card.dryRun;
              const cancelOpen = hasOpen ? window.confirm('Also cancel open Sell Limit orders on MEXC?') : false;
              onDelete(card.id, cancelOpen);
            }}
            title="Delete Card"
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      {/* Price & Trigger Info */}
      <div className="metrics-3">
        <div className="metric-box">
          <div className="metric-label">Current Price</div>
          <div className="metric-val">${fmtPrice(card.currentPrice)}</div>
        </div>
        <div className="metric-box">
          <div className="metric-label">Reference Price</div>
          <div className="metric-val">${fmtPrice(card.referencePrice)}</div>
        </div>
        <div className="metric-box">
          <div className="metric-label">Next Buy (-{card.priceDecreasePct}%)</div>
          <div className="metric-val" style={{ color: '#38bdf8' }}>${fmtPrice(card.nextBuyTriggerPrice)}</div>
          <div style={{ fontSize: '0.65rem', color: 'var(--text-muted)', marginTop: '0.1rem' }}>
            Step ↓ &lt;= ${fmtPrice(card.nextBuyTriggerPrice * (1 - card.priceDecreasePct / 100))}
          </div>
        </div>
      </div>

      {/* 3 Entry Gate Checks */}
      <div className="gate-row">
        <div className={`gate-pill ${card.lastCheck?.priceDropMet ? 'ok' : 'wait'}`}>
          <div style={{ color: 'var(--text-secondary)' }}>Price Drop</div>
          <strong className="mono" style={{ color: card.lastCheck?.priceDropMet ? '#34d399' : '#fbbf24' }}>
            {dropDonePct >= 0 ? `-${dropDonePct.toFixed(2)}%` : `+${Math.abs(dropDonePct).toFixed(2)}%`} / -{card.priceDecreasePct}%
          </strong>
        </div>

        <div className={`gate-pill ${card.lastCheck?.obiMet ? 'ok' : 'wait'}`}>
          <div style={{ color: 'var(--text-secondary)' }}>OB Index</div>
          <strong className="mono" style={{ color: card.lastCheck?.obiMet ? '#34d399' : '#fbbf24' }}>
            {card.currentObiPct.toFixed(1)}% / ≥{card.targetObiPct}%
          </strong>
        </div>

        <div className={`gate-pill ${card.lastCheck?.rsiMet ? 'ok' : 'wait'}`}>
          <div style={{ color: 'var(--text-secondary)' }}>{card.rsiTimeframe || '4h'} RSI</div>
          <strong className="mono" style={{ color: card.lastCheck?.rsiMet ? '#34d399' : '#fbbf24' }}>
            {card.currentRsi4h.toFixed(1)} / ≤{card.targetRsi4h}
          </strong>
        </div>
      </div>

      {/* Config Line */}
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.35rem', fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
        <span>Order: <strong className="mono">${card.investmentUsdt}</strong></span>
        <span>TP: <strong className="mono">+{card.takeProfitPct}%</strong></span>
        <span>Trail: <strong className="mono">↑+{card.upTrailPct ?? 1}% / ↓-{card.priceDecreasePct}%</strong></span>
        <span>Hits: <strong className="mono">{card.totalTradesCompleted}</strong></span>
        {card.lastCheck?.checkedAt && (
          <span className="mono" style={{ color: 'var(--text-muted)' }}>
            {new Date(card.lastCheck.checkedAt).toLocaleTimeString()}
          </span>
        )}
      </div>

      {card.lastError && <div className="alert-err">{card.lastError}</div>}

      {/* Active Open Sell Limits */}
      {card.openPositions.length > 0 && (
        <div className="positions-list">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.74rem', fontWeight: 700, color: '#34d399' }}>
            <span>Active Sell Limits Placed ({card.openPositions.length})</span>
            <span className="mono" style={{ color: '#94a3b8', fontWeight: 600 }}>
              Lowest Open: ${fmtPrice(Math.min(...card.openPositions.map((p) => p.buyPrice)))}
            </span>
          </div>
          {card.openPositions.map((pos) => (
            <div className="pos-item" key={pos.id}>
              <div>
                <div className="mono" style={{ fontWeight: 700 }}>
                  Buy ${fmtPrice(pos.buyPrice)} → Sell Limit ${fmtPrice(pos.sellLimitPrice)}
                </div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-secondary)' }}>
                  Qty: {pos.quantity} | Invested: ${pos.investedUsdt.toFixed(2)} | Order: {pos.sellOrderId || 'Retrying...'}
                </div>
              </div>
              <span className="badge badge-live">
                {pos.status === 'SELL_LIMIT_PLACED' ? 'Limit Set' : 'Retrying'}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Recent Take-Profit Hits on This Card */}
      {card.completedTrades.length > 0 && (
        <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '0.6rem' }}>
          <div style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>
            Recent Take Profits
          </div>
          {card.completedTrades.slice(0, 3).map((t) => (
            <div key={t.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', padding: '0.2rem 0' }}>
              <span className="mono">
                ${fmtPrice(t.buyPrice)} → ${fmtPrice(t.sellPrice)}
              </span>
              <span className="mono" style={{ color: '#34d399', fontWeight: 700 }}>
                +${t.profitUsdt.toFixed(4)} (+{t.profitPct.toFixed(2)}%)
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default memo(TradeCardItem);
