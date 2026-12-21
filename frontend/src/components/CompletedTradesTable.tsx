import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, TrendingUp } from 'lucide-react';
import type { CompletedTrade } from '../types';

interface CompletedTradesTableProps {
  trades: CompletedTrade[];
}

const PAGE_SIZE = 50;

function getPageNumbers(current: number, total: number): (number | '...')[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages: (number | '...')[] = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push('...');
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push('...');
  pages.push(total);
  return pages;
}

export default function CompletedTradesTable({ trades }: CompletedTradesTableProps) {
  const [page, setPage] = useState(1);

  const totalPages = Math.max(1, Math.ceil(trades.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  const startIdx = (safePage - 1) * PAGE_SIZE;
  const endIdx = Math.min(startIdx + PAGE_SIZE, trades.length);
  const pageTrades = trades.slice(startIdx, endIdx);
  const pageNumbers = getPageNumbers(safePage, totalPages);

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <TrendingUp size={17} color="#10b981" /> Completed Take-Profit Sells ({trades.length})
        </span>
        {trades.length > 0 && (
          <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
            Showing {startIdx + 1}–{endIdx} of {trades.length} • Page {safePage}/{totalPages}
          </span>
        )}
      </div>

      {trades.length === 0 ? (
        <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
          No Sell Limits have filled yet. When an open Sell Limit hits on MEXC, its exact profit will appear here.
        </p>
      ) : (
        <>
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
                {pageTrades.map((t) => (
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

          {totalPages > 1 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '0.75rem',
                marginTop: '0.9rem',
                paddingTop: '0.75rem',
                borderTop: '1px solid var(--border)'
              }}
            >
              <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                Page {safePage} of {totalPages} ({trades.length} total trades)
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft size={14} /> Prev
                </button>
                {pageNumbers.map((item, idx) =>
                  item === '...' ? (
                    <span
                      key={`ellipsis-${idx}`}
                      style={{ padding: '0 0.35rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}
                    >
                      …
                    </span>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      className={`btn btn-sm ${item === safePage ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setPage(item)}
                    >
                      {item}
                    </button>
                  )
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Next <ChevronRight size={14} />
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
