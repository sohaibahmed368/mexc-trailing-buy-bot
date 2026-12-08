import { RefreshCw, Wallet } from 'lucide-react';
import type { Balance } from '../types';

interface BalancesProps {
  balances: Balance[];
  totalUsdt: number;
  loading: boolean;
  hasCredentials: boolean;
  onRefresh: () => void;
}

export default function Balances({ balances, totalUsdt, loading, hasCredentials, onRefresh }: BalancesProps) {
  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <Wallet size={17} color="#38bdf8" /> Spot Wallet
        </span>
        {hasCredentials && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh} disabled={loading}>
            <RefreshCw size={13} />
          </button>
        )}
      </div>

      {!hasCredentials ? (
        <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
          Connect MEXC API keys to view live Spot balances.
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <div style={{ background: 'var(--bg-panel)', borderRadius: '10px', padding: '0.75rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Net Portfolio Value</span>
            <strong className="mono" style={{ fontSize: '1.05rem', color: '#00f2fe' }}>
              ${totalUsdt.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT
            </strong>
          </div>

          <div className="balance-scroll">
            {balances.map((b) => (
              <div className="balance-row" key={b.asset}>
                <div>
                  <strong>{b.asset}</strong>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    Free: {b.free.toFixed(6).replace(/\.?0+$/, '')}
                    {b.locked > 0 ? ` | Locked: ${b.locked.toFixed(6).replace(/\.?0+$/, '')}` : ''}
                  </div>
                </div>
                <span className="mono" style={{ color: '#cbd5e1' }}>
                  ${(b.estUsdtValue || 0).toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
