import { Terminal, Trash2 } from 'lucide-react';
import type { LogEntry } from '../types';

interface LogsConsoleProps {
  logs: LogEntry[];
  onClear: () => void;
}

export default function LogsConsole({ logs, onClear }: LogsConsoleProps) {
  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <Terminal size={17} color="#00f2fe" /> Live Bot Execution Logs
        </span>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClear}>
          <Trash2 size={12} /> Clear
        </button>
      </div>

      <div className="logs-box">
        {logs.length === 0 ? (
          <div style={{ color: 'var(--text-muted)' }}>Waiting for bot activity...</div>
        ) : (
          logs.map((entry) => (
            <div key={entry.id} className={`log-line ${entry.type}`}>
              <span style={{ color: 'var(--text-muted)' }}>
                [{new Date(entry.timestamp).toLocaleTimeString()}]
              </span>{' '}
              {entry.message}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
