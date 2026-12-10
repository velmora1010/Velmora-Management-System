import { useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Card } from '../../components/ui/Card';
import { useCustomerTickets } from '../../contexts/CustomerTicketsContext';
import { TicketLoadErrorState } from '../../components/customer-tickets/TicketLoadErrorState';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer,
  PieChart, Pie, Cell, LineChart, Line, Legend
} from 'recharts';
import { Ticket, Clock, AlertTriangle, CheckCircle2, PackageX, IndianRupee, RefreshCcw, Loader, PackageCheck, Plus, RefreshCw } from 'lucide-react';
import type { TicketAnalyticsRow } from '../../services/customerTicketsService';

const COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#f97316'];

export const CustomerTicketsDashboard = () => {
  const { dashboardSlice, loadDashboard } = useCustomerTickets();
  const { analytics: stats, loading, isRefreshing, hasLoadedOnce, error } = dashboardSlice;

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  const issueTypeData = useMemo(
    () =>
      Object.keys(stats.issueTypeCount)
        .map(key => ({ name: key, value: stats.issueTypeCount[key] }))
        .sort((a, b) => b.value - a.value),
    [stats.issueTypeCount]
  );

  const stateWiseData = useMemo(
    () =>
      Object.keys(stats.stateWiseCount)
        .map(key => ({ name: key, value: stats.stateWiseCount[key] }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 10),
    [stats.stateWiseCount]
  );

  const courierData = useMemo(
    () =>
      Object.keys(stats.courierPartnerCount)
        .map(key => ({ name: key, value: stats.courierPartnerCount[key] }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 10),
    [stats.courierPartnerCount]
  );

  const dailyTrendData = useMemo(() => {
    const dailyMap: Record<string, { timestamp: number; label: string; tickets: number }> = {};
    stats.analyticsRows.forEach((t: TicketAnalyticsRow) => {
      if (!t.createdAt) return;
      const d = new Date(t.createdAt);
      if (isNaN(d.getTime())) return;
      const key = d.toISOString().slice(0, 10);
      if (!dailyMap[key]) {
        dailyMap[key] = {
          timestamp: new Date(key).getTime(),
          label: d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }),
          tickets: 0,
        };
      }
      dailyMap[key].tickets += 1;
    });
    return Object.values(dailyMap)
      .sort((a, b) => a.timestamp - b.timestamp)
      .map(item => ({ date: item.label, tickets: item.tickets }));
  }, [stats.analyticsRows]);

  // 1. Initial Loading State
  if ((loading || (!hasLoadedOnce && !error)) && !hasLoadedOnce) {
    return (
      <div className="flex flex-col h-[50vh] items-center justify-center gap-3">
        <Loader className="animate-spin text-primary" size={32} />
        <p className="text-sm text-muted">Loading customer ticket analytics...</p>
      </div>
    );
  }

  // 2. Error State (initial load failed)
  if (error && !hasLoadedOnce) {
    return (
      <TicketLoadErrorState
        error={error}
        title="Unable to Load Ticket Dashboard"
        onRetry={() => loadDashboard({ force: true })}
        isRetrying={loading || isRefreshing}
      />
    );
  }

  // 3. Success State (with Empty State handling if 0 tickets exist)
  return (
    <div className="space-y-8 animate-in fade-in duration-300">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Customer Tickets Analytics</h1>
          <p className="text-muted text-sm mt-1">Live dashboard for tracking courier and product issues.</p>
        </div>

        <button
          type="button"
          onClick={() => loadDashboard({ force: true })}
          disabled={isRefreshing}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-card border border-border text-sm font-medium text-muted hover:text-white hover:border-primary/40 transition-colors cursor-pointer disabled:opacity-60 self-start sm:self-auto"
          title="Refresh ticket analytics"
        >
          <RefreshCw size={15} className={isRefreshing ? 'animate-spin text-primary' : ''} />
          <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      {error && hasLoadedOnce && (
        <TicketLoadErrorState
          error={error}
          compact
          onRetry={() => loadDashboard({ force: true })}
          isRetrying={isRefreshing}
        />
      )}

      <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
        <Card className="p-4 bg-gradient-to-br from-indigo-500/10 to-indigo-600/5 border-indigo-500/20">
          <div className="flex justify-between items-start mb-2">
            <h3 className="text-muted font-medium text-sm">Total Tickets</h3>
            <Ticket className="text-indigo-400" size={18} />
          </div>
          <p className="text-2xl font-bold text-white">{stats.totalTickets}</p>
        </Card>

        <Card className="p-4 bg-gradient-to-br from-rose-500/10 to-rose-600/5 border-rose-500/20">
          <div className="flex justify-between items-start mb-2">
            <h3 className="text-muted font-medium text-sm">Open Tickets</h3>
            <AlertTriangle className="text-rose-400" size={18} />
          </div>
          <p className="text-2xl font-bold text-white">{stats.openTickets}</p>
        </Card>

        <Card className="p-4 bg-gradient-to-br from-amber-500/10 to-amber-600/5 border-amber-500/20">
          <div className="flex justify-between items-start mb-2">
            <h3 className="text-muted font-medium text-sm">Resend Products</h3>
            <PackageCheck className="text-amber-400" size={18} />
          </div>
          <p className="text-2xl font-bold text-white">{stats.resendTickets}</p>
        </Card>

        <Card className="p-4 bg-gradient-to-br from-emerald-500/10 to-emerald-600/5 border-emerald-500/20">
          <div className="flex justify-between items-start mb-2">
            <h3 className="text-muted font-medium text-sm">Resolved</h3>
            <CheckCircle2 className="text-emerald-400" size={18} />
          </div>
          <p className="text-2xl font-bold text-white">{stats.resolvedTickets}</p>
        </Card>

        <Card className="p-4 bg-gradient-to-br from-red-500/10 to-red-600/5 border-red-500/20 col-span-2 md:col-span-1">
          <div className="flex justify-between items-start mb-2">
            <h3 className="text-muted font-medium text-sm">Overdue {'>'}3 Days</h3>
            <Clock className="text-red-400" size={18} />
          </div>
          <p className="text-2xl font-bold text-white">{stats.overdueTickets}</p>
        </Card>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-500/10 rounded-lg text-blue-400">
              <RefreshCcw size={18} />
            </div>
            <div>
              <p className="text-muted text-xs font-medium">Replacements</p>
              <p className="text-lg font-bold text-white">{stats.replacementCount}</p>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-emerald-500/10 rounded-lg text-emerald-400">
              <IndianRupee size={18} />
            </div>
            <div>
              <p className="text-muted text-xs font-medium">Refunds</p>
              <p className="text-lg font-bold text-white">{stats.refundCount}</p>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-rose-500/10 rounded-lg text-rose-400">
              <PackageX size={18} />
            </div>
            <div>
              <p className="text-muted text-xs font-medium">Damaged</p>
              <p className="text-lg font-bold text-white">{stats.damagedCount}</p>
            </div>
          </div>
        </Card>
        <Card className="p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-cyan-500/10 rounded-lg text-cyan-400">
              <Clock size={18} />
            </div>
            <div>
              <p className="text-muted text-xs font-medium">Avg Resolution</p>
              <p className="text-lg font-bold text-white">{stats.avgResolutionDays} <span className="text-sm font-normal text-muted">Days</span></p>
            </div>
          </div>
        </Card>
      </div>

      {stats.totalTickets === 0 ? (
        <Card className="p-10 text-center space-y-4">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
            <Ticket size={28} />
          </div>
          <div className="space-y-1">
            <h3 className="text-lg font-semibold text-white">No Customer Tickets Yet</h3>
            <p className="text-sm text-muted max-w-md mx-auto">
              Once customer tickets are created, issue breakdowns, daily trends, state analytics, and courier charts will appear here automatically.
            </p>
          </div>
          <Link
            to="/tickets/new"
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary hover:bg-primary/90 text-white text-sm font-medium transition-colors"
          >
            <Plus size={16} />
            <span>Create First Ticket</span>
          </Link>
        </Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card className="p-6">
            <h3 className="text-lg font-semibold text-white mb-6">Issue Type Distribution</h3>
            <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={issueTypeData}
                    cx="50%"
                    cy="50%"
                    innerRadius={60}
                    outerRadius={100}
                    paddingAngle={5}
                    dataKey="value"
                  >
                    {issueTypeData.map((_, index) => (
                      <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                    ))}
                  </Pie>
                  <RechartsTooltip
                    contentStyle={{ backgroundColor: '#1e293b', border: 'none', borderRadius: '8px', color: '#fff' }}
                  />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </Card>

          <Card className="p-6">
            <h3 className="text-lg font-semibold text-white mb-6">Daily Ticket Trend</h3>
            <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={dailyTrendData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#334155" vertical={false} />
                  <XAxis dataKey="date" stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} />
                  <YAxis stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} />
                  <RechartsTooltip
                    contentStyle={{ backgroundColor: '#1e293b', border: 'none', borderRadius: '8px', color: '#fff' }}
                  />
                  <Line type="monotone" dataKey="tickets" stroke="#6366f1" strokeWidth={3} dot={{ fill: '#6366f1', strokeWidth: 2 }} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </Card>

          <Card className="p-6">
            <h3 className="text-lg font-semibold text-white mb-6">Top 10 States with Issues</h3>
            <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={stateWiseData} layout="vertical" margin={{ left: 20 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#334155" horizontal={true} vertical={false} />
                  <XAxis type="number" stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} />
                  <YAxis dataKey="name" type="category" stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} width={80} />
                  <RechartsTooltip
                    cursor={{ fill: '#334155', opacity: 0.4 }}
                    contentStyle={{ backgroundColor: '#1e293b', border: 'none', borderRadius: '8px', color: '#fff' }}
                  />
                  <Bar dataKey="value" fill="#3b82f6" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </Card>

          <Card className="p-6">
            <h3 className="text-lg font-semibold text-white mb-6">Top Courier Partners (Issues)</h3>
            <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={courierData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#334155" vertical={false} />
                  <XAxis dataKey="name" stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} />
                  <YAxis stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} />
                  <RechartsTooltip
                    cursor={{ fill: '#334155', opacity: 0.4 }}
                    contentStyle={{ backgroundColor: '#1e293b', border: 'none', borderRadius: '8px', color: '#fff' }}
                  />
                  <Bar dataKey="value" fill="#ec4899" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
};
