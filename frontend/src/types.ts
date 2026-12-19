export type RsiTimeframe = '15m' | '1h' | '2h' | '3h' | '4h';

export interface BotConfig {
  hasCredentials: boolean;
  apiKey: string;
  saveToDisk: boolean;
  pollIntervalMs: number;
}

export interface Balance {
  asset: string;
  free: number;
  locked: number;
  price?: number;
  estUsdtValue?: number;
}

export interface OpenPosition {
  id: string;
  buyOrderId: string;
  sellOrderId: string | null;
  buyPrice: number;
  sellLimitPrice: number;
  quantity: number;
  investedUsdt: number;
  expectedProfitUsdt: number;
  status: 'SELL_LIMIT_PLACED' | 'SELL_RETRY_PENDING';
  boughtAt: string;
}

export interface CompletedTrade {
  id: string;
  symbol: string;
  buyOrderId: string;
  sellOrderId: string | null;
  buyPrice: number;
  sellPrice: number;
  quantity: number;
  investedUsdt: number;
  receivedUsdt: number;
  profitUsdt: number;
  profitPct: number;
  boughtAt: string;
  soldAt: string;
  dryRun: boolean;
}

export interface BotCard {
  id: string;
  symbol: string;
  investmentUsdt: number;
  priceDecreasePct: number;
  upTrailPct?: number;
  targetObiPct: number;
  targetRsi4h: number;
  rsiTimeframe?: RsiTimeframe;
  takeProfitPct: number;
  dryRun: boolean;
  active: boolean;
  createdAt: string;
  startPrice: number;
  referencePrice: number;
  nextBuyTriggerPrice: number;
  currentPrice: number;
  currentObiPct: number;
  bidUsd: number;
  askUsd: number;
  currentRsi4h: number;
  lastCheck: {
    priceDropMet: boolean;
    obiMet: boolean;
    rsiMet: boolean;
    checkedAt: string;
  };
  openPositions: OpenPosition[];
  completedTrades: CompletedTrade[];
  totalTradesCompleted: number;
  totalProfitUsdt: number;
  lastError: string | null;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  message: string;
  type: string;
  symbol: string | null;
}
