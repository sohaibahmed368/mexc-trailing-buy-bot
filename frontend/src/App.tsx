import { useEffect, useMemo, useState } from 'react';
import io from 'socket.io-client';
import CredentialForm from './components/CredentialForm';
import Balances from './components/Balances';
import CreateCardForm from './components/CreateCardForm';
import TradeCardItem from './components/TradeCardItem';
import CompletedTradesTable from './components/CompletedTradesTable';
import LogsConsole from './components/LogsConsole';
import type { Balance, BotCard, BotConfig, CompletedTrade, LogEntry, RsiTimeframe } from './types';

const BACKEND_URL = import.meta.env.DEV ? 'http://localhost:8100' : window.location.origin;

export default function App() {
  const [config, setConfig] = useState<BotConfig>({
    hasCredentials: false,
    apiKey: '',
    saveToDisk: false,
    pollIntervalMs: 2500
  });
  const [balances, setBalances] = useState<Balance[]>([]);
  const [totalUsdt, setTotalUsdt] = useState(0);
  const [balancesLoading, setBalancesLoading] = useState(false);
  const [symbols, setSymbols] = useState<string[]>([]);
  const [cards, setCards] = useState<BotCard[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [wsConnected, setWsConnected] = useState(false);

  const loadConfig = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/config`);
      const data = await res.json();
      setConfig(data);
      return Boolean(data.hasCredentials);
    } catch {
      return false;
    }
  };

  const loadBalances = async () => {
    setBalancesLoading(true);
    try {
      const res = await fetch(`${BACKEND_URL}/api/balances`);
      if (res.ok) {
        const data = await res.json();
        setBalances(data.balances || []);
        setTotalUsdt(data.totalUsdt || 0);
      }
    } finally {
      setBalancesLoading(false);
    }
  };

  const loadInitialData = async () => {
    const hasCreds = await loadConfig();
    if (hasCreds) loadBalances();

    try {
      const [symRes, cardsRes, logsRes] = await Promise.all([
        fetch(`${BACKEND_URL}/api/symbols`),
        fetch(`${BACKEND_URL}/api/cards`),
        fetch(`${BACKEND_URL}/api/logs`)
      ]);
      if (symRes.ok) setSymbols(await symRes.json());
      if (cardsRes.ok) setCards(await cardsRes.json());
      if (logsRes.ok) setLogs(await logsRes.json());
    } catch {
      // Initial HTTP errors recover via Socket.IO
    }
  };

  useEffect(() => {
    loadInitialData();

    const socket = io(BACKEND_URL);
    socket.on('connect', () => setWsConnected(true));
    socket.on('disconnect', () => setWsConnected(false));
    socket.on('cards_update', (updatedCards: BotCard[]) => setCards(updatedCards));
    socket.on('cards_tick', (deltas: Array<Partial<BotCard> & { id: string }>) => {
      setCards((prev) => {
        if (prev.length === 0) return prev;
        const map = new Map(deltas.map((d) => [d.id, d]));
        return prev.map((c) => {
          const d = map.get(c.id);
          return d ? { ...c, ...d } : c;
        });
      });
    });
    socket.on('logs_init', (initialLogs: LogEntry[]) => setLogs(initialLogs));
    socket.on('log_new', (newLog: LogEntry) => {
      setLogs((prev) => [newLog, ...prev].slice(0, 150));
    });

    return () => {
      socket.disconnect();
    };
  }, []);

  const handleCreateCard = async (payload: {
    symbol: string;
    investmentUsdt: number;
    priceDecreasePct: number;
    upTrailPct: number;
    targetObiPct: number;
    targetRsi4h: number;
    rsiTimeframe: RsiTimeframe;
    takeProfitPct: number;
    dryRun: boolean;
  }) => {
    const res = await fetch(`${BACKEND_URL}/api/cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to create card.');
  };

  const handleToggleCard = async (id: string) => {
    await fetch(`${BACKEND_URL}/api/cards/${id}/toggle`, { method: 'PATCH' });
  };

  const handleDeleteCard = async (id: string, cancelOpen: boolean) => {
    await fetch(`${BACKEND_URL}/api/cards/${id}?cancelOpen=${cancelOpen ? 'true' : 'false'}`, {
      method: 'DELETE'
    });
  };

  const handleClearLogs = async () => {
    await fetch(`${BACKEND_URL}/api/logs`, { method: 'DELETE' });
    setLogs([]);
  };

  const totalOpenSellLimits = useMemo(
    () => cards.reduce((sum, c) => sum + (c.openPositions?.length || 0), 0),
    [cards]
  );

  const totalRealizedProfit = useMemo(
    () => cards.reduce((sum, c) => sum + (c.totalProfitUsdt || 0), 0),
    [cards]
  );

  const allCompletedTrades = useMemo(() => {
    const merged: CompletedTrade[] = [];
    cards.forEach((c) => {
      if (Array.isArray(c.completedTrades)) {
        merged.push(...c.completedTrades);
      }
    });
    return merged.sort((a, b) => new Date(b.soldAt).getTime() - new Date(a.soldAt).getTime());
  }, [cards]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">M</div>
          <div className="brand-text">
            <h1>MEXC Dip-Buy & Limit-Sell Bot</h1>
            <p>Price-Drop Step Guard + Live OB Index + 15m–4h RSI + Instant Limit Sell</p>
          </div>
        </div>

        <div className="topbar-stats">
          <div className="stat-chip">
            <span>Cards:</span>
            <strong>{cards.length}</strong>
          </div>
          <div className="stat-chip">
            <span>Open Sell Limits:</span>
            <strong>{totalOpenSellLimits}</strong>
          </div>
          <div className="stat-chip">
            <span>Total Profit:</span>
            <strong style={{ color: '#34d399' }}>+${totalRealizedProfit.toFixed(4)} USDT</strong>
          </div>
          <div className="stat-chip">
            <span className={`status-dot ${wsConnected ? 'on' : 'off'}`} />
            <span>{wsConnected ? 'Connected' : 'Reconnecting'}</span>
          </div>
        </div>
      </header>

      <div className="layout-grid">
        <aside className="sidebar">
          <CredentialForm
            config={config}
            backendUrl={BACKEND_URL}
            onUpdated={async () => {
              const hasCreds = await loadConfig();
              if (hasCreds) await loadBalances();
              else {
                setBalances([]);
                setTotalUsdt(0);
              }
            }}
          />
          <CreateCardForm
            availableSymbols={symbols}
            hasCredentials={config.hasCredentials}
            onCreate={handleCreateCard}
          />
          <Balances
            balances={balances}
            totalUsdt={totalUsdt}
            loading={balancesLoading}
            hasCredentials={config.hasCredentials}
            onRefresh={loadBalances}
          />
        </aside>

        <main className="main-col">
          <section className="panel">
            <div className="panel-header">
              <span className="panel-title">Active Trade Cards ({cards.length})</span>
            </div>

            {cards.length === 0 ? (
              <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)' }}>
                Create a Trade Card on the left (e.g. BTCUSDT, 0.5% price decrease, OB Index ≥ 60%, 4h RSI ≤ 40, Sell Limit +0.6%) to start tracking.
              </p>
            ) : (
              <div className="cards-grid">
                {cards.map((card) => (
                  <TradeCardItem
                    key={card.id}
                    card={card}
                    onToggle={handleToggleCard}
                    onDelete={handleDeleteCard}
                  />
                ))}
              </div>
            )}
          </section>

          <CompletedTradesTable trades={allCompletedTrades} />
          <LogsConsole logs={logs} onClear={handleClearLogs} />
        </main>
      </div>
    </div>
  );
}
