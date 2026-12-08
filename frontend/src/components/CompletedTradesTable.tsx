import { TrendingUp } from 'lucide-react';
import type { CompletedTrade } from '../types';

interface CompletedTradesTableProps {
  trades: CompletedTrade[];
}

export default function CompletedTradesTable({ trades }: CompletedTradesTableProps) {
  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <TrendingUp size={17} color="#10b981" /> Completed Take-Profit Sells ({trades.length})
        </span>
      </div>

      {trades.length === 0 ? (
        <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
          No Sell Limits have filled yet. When an open Sell Limit hits on MEXC, its exact profit will appear here.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Pair</th>
                <th>Mode</th>
                <th>Buy Price</th>
                <th>Sell Limit Price</th>
                <th>Profit</th>
              </tr>
            </thead>
            <tbody>
              {trades.slice(0, 50).map((t) => (
                <tr key={t.id}>
                  <td style={{ color: 'var(--text-secondary)' }}>{new Date(t.soldAt).toLocaleString()}</td>
                  <td><strong>{t.symbol}</strong></td>
                  <td>
                    <span className={`badge ${t.dryRun ? 'badge-sim' : 'badge-live'}`}>
                      {t.dryRun ? 'SIM' : 'LIVE'}
                    </span>
                  </td>
                  <td className="mono">${t.buyPrice.toFixed(4)}</td>
                  <td className="mono">${t.sellPrice.toFixed(4)}</td>
                  <td className="mono" style={{ color: '#34d399', fontWeight: 700 }}>
                    +${t.profitUsdt.toFixed(4)} USDT (+{t.profitPct.toFixed(2)}%)
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
