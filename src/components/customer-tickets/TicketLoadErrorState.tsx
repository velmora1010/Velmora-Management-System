import React from 'react';
import { AlertTriangle, RefreshCw, Clock, WifiOff } from 'lucide-react';
import { Card } from '../ui/Card';
import type { TicketErrorState } from '../../services/customerTicketsService';

interface TicketLoadErrorStateProps {
  error: TicketErrorState;
  title?: string;
  onRetry: () => void;
  isRetrying?: boolean;
  compact?: boolean;
}

export const TicketLoadErrorState: React.FC<TicketLoadErrorStateProps> = ({
  error,
  title = 'Unable to Load Customer Tickets',
  onRetry,
  isRetrying = false,
  compact = false,
}) => {
  const Icon = error.isTimeout ? Clock : error.code ? AlertTriangle : WifiOff;

  if (compact) {
    return (
      <div
        role="alert"
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/25 text-rose-200 text-sm"
      >
        <div className="flex items-start gap-2.5 min-w-0">
          <Icon size={18} className="text-rose-400 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="font-medium text-rose-100">{error.message}</p>
            <p className="text-xs text-rose-300/75 font-mono truncate mt-0.5">{error.technicalDetails}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRetry}
          disabled={isRetrying}
          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-100 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 shrink-0"
        >
          <RefreshCw size={14} className={isRetrying ? 'animate-spin' : ''} />
          <span>{isRetrying ? 'Retrying...' : 'Retry'}</span>
        </button>
      </div>
    );
  }

  return (
    <Card className="p-8 max-w-xl mx-auto my-8 border-rose-500/30 bg-rose-500/5">
      <div className="flex flex-col items-center text-center space-y-4">
        <div className="w-14 h-14 rounded-2xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center text-rose-400">
          <Icon size={28} />
        </div>

        <div className="space-y-1.5">
          <h2 className="text-lg font-bold text-white">{title}</h2>
          <p className="text-sm text-muted max-w-md leading-relaxed">{error.message}</p>
        </div>

        <div className="w-full p-3 rounded-xl bg-background/80 border border-border/70 text-left">
          <p className="text-[11px] uppercase tracking-wider font-semibold text-muted mb-1">
            Technical Details
          </p>
          <p className="text-xs font-mono text-rose-300/90 break-words">
            {error.technicalDetails}
          </p>
        </div>

        <button
          type="button"
          onClick={onRetry}
          disabled={isRetrying}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary hover:bg-primary/90 text-white text-sm font-semibold shadow-md shadow-primary/20 transition-all cursor-pointer disabled:opacity-60"
        >
          <RefreshCw size={16} className={isRetrying ? 'animate-spin' : ''} />
          <span>{isRetrying ? 'Retrying...' : 'Retry Loading Tickets'}</span>
        </button>
      </div>
    </Card>
  );
};
