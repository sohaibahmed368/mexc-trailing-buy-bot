import React, { useState } from 'react';
import { KeyRound, ShieldCheck, Unplug } from 'lucide-react';
import type { BotConfig } from '../types';

interface CredentialFormProps {
  config: BotConfig;
  backendUrl: string;
  onUpdated: () => Promise<void>;
}

export default function CredentialForm({ config, backendUrl, onUpdated }: CredentialFormProps) {
  const [apiKey, setApiKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [saveToDisk, setSaveToDisk] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch(`${backendUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: apiKey.trim(), secretKey: secretKey.trim(), saveToDisk })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to connect MEXC API.');
      setApiKey('');
      setSecretKey('');
      await onUpdated();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleDisconnect = async () => {
    if (!window.confirm('Disconnect MEXC API keys? Live buy and Sell Limit monitoring will pause until reconnected.')) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await fetch(`${backendUrl}/api/config`, { method: 'DELETE' });
      await onUpdated();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Disconnect failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <KeyRound size={17} color="#00f2fe" /> MEXC API Credentials
        </span>
      </div>

      {config.hasCredentials ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <div style={{ background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.3)', borderRadius: '9px', padding: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', color: '#34d399', fontWeight: 700, fontSize: '0.85rem' }}>
              <ShieldCheck size={16} /> Connected to MEXC Spot
            </div>
            <div className="mono" style={{ fontSize: '0.78rem', color: '#cbd5e1', marginTop: '0.35rem' }}>
              Key: {config.apiKey}
            </div>
          </div>

          <button type="button" className="btn btn-danger btn-sm" onClick={handleDisconnect} disabled={loading}>
            <Unplug size={14} /> Disconnect API Keys
          </button>
        </div>
      ) : (
        <form onSubmit={handleConnect} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <div className="field">
            <label>MEXC Access Key</label>
            <input
              className="input"
              type="text"
              placeholder="mx0vgl..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label>MEXC Secret Key</label>
            <input
              className="input"
              type="password"
              placeholder="Enter Secret Key"
              value={secretKey}
              onChange={(e) => setSecretKey(e.target.value)}
              required
            />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.8rem', color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input type="checkbox" checked={saveToDisk} onChange={(e) => setSaveToDisk(e.target.checked)} />
            Save keys locally on server
          </label>
          {error && <div className="alert-err">{error}</div>}
          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'Verifying...' : 'Connect MEXC API'}
          </button>
        </form>
      )}
    </div>
  );
}
