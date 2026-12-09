import { useState, useEffect } from 'react';
import { Outlet, Link, useLocation, useNavigate } from 'react-router-dom';
import { Ticket, ListTodo, CheckCircle2, LayoutDashboard, ChevronLeft, PackageCheck, Plus } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { isResendProductTicket } from '../config/ticketConfig';
import { ErrorBoundary } from '../components/system/ErrorBoundary';

export const CustomerTicketsLayout = () => {
  const location = useLocation();
  const navigate = useNavigate();

  const [openCount, setOpenCount] = useState(0);
  const [resendCount, setResendCount] = useState(0);
  const [resolvedCount, setResolvedCount] = useState(0);

  const fetchCounts = async () => {
    try {
      const { data: openData } = await supabase
        .from('customer_tickets')
        .select('issue_type, sub_issue')
        .neq('status', 'Resolved');

      const { count: resolved } = await supabase
        .from('customer_tickets')
        .select('*', { count: 'exact', head: true })
        .eq('status', 'Resolved');

      const totalActive = (openData || []).length;
      const resend = (openData || []).filter(t => isResendProductTicket({ issueType: t.issue_type, subIssue: t.sub_issue })).length;
      const normalOpen = totalActive - resend;

      setOpenCount(normalOpen > 0 ? normalOpen : 0);
      setResendCount(resend || 0);
      setResolvedCount(resolved || 0);
    } catch (err) {
      console.error('Failed to fetch ticket counts from Supabase:', err);
    }
  };

  useEffect(() => {
    fetchCounts();

    const handleTicketsUpdated = () => {
      fetchCounts();
    };
    window.addEventListener('customer_tickets_updated', handleTicketsUpdated);

    // Subscribe to changes on customer_tickets table to update counts in real time
    const channelName = `customer-tickets-changes-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'customer_tickets',
        },
        () => {
          fetchCounts();
        }
      )
      .subscribe();

    return () => {
      window.removeEventListener('customer_tickets_updated', handleTicketsUpdated);
      supabase.removeChannel(channel);
    };
  }, []);

  const navigation = [
    { name: 'Dashboard', href: '/tickets/dashboard', icon: LayoutDashboard },
    { 
      name: 'Open Tickets', 
      href: '/tickets/open', 
      icon: ListTodo, 
      count: openCount, 
      badgeColor: 'bg-rose-500/20 text-rose-400 border border-rose-500/30' 
    },
    { 
      name: 'Resend Products', 
      href: '/tickets/resend', 
      icon: PackageCheck, 
      count: resendCount, 
      badgeColor: 'bg-amber-500/20 text-amber-400 border border-amber-500/30' 
    },
    { 
      name: 'Resolved Tickets', 
      href: '/tickets/resolved', 
      icon: CheckCircle2, 
      count: resolvedCount, 
      badgeColor: 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' 
    },
  ];

  return (
    <div className="flex flex-col h-full w-full bg-background overflow-hidden animate-in fade-in duration-300">
      {/* Top Header & Navigation Bar */}
      <header className="bg-card border-b border-border px-4 md:px-6 pt-4 pb-2 shrink-0 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-500 shrink-0">
              <Ticket size={20} />
            </div>
            <div>
              <h1 className="text-xl font-bold text-white tracking-tight flex items-center gap-2">
                Tickets
              </h1>
              <p className="text-xs text-muted">Manage and track all customer tickets</p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {location.pathname !== '/tickets/new' && (
              <Link
                to="/tickets/new"
                className="bg-primary hover:bg-primary/90 text-white px-3.5 py-1.5 rounded-xl flex items-center gap-2 font-medium transition-colors text-sm shadow-md shadow-primary/20"
                title="Add New Customer Ticket"
              >
                <Plus size={16} />
                <span>Add Ticket</span>
              </Link>
            )}

            <button
              onClick={() => {
                if (location.pathname.startsWith('/tickets/open') || location.pathname.startsWith('/tickets/dashboard') || location.pathname.startsWith('/tickets/resolved') || location.pathname.startsWith('/tickets/resend')) {
                  navigate('/');
                } else {
                  navigate('/tickets/open');
                }
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-background border border-border/70 text-muted hover:text-white hover:border-border transition-colors text-sm font-medium cursor-pointer"
              title="Go Back"
            >
              <ChevronLeft size={18} />
              <span className="hidden sm:inline">Back</span>
            </button>
          </div>
        </div>

        {/* Horizontal Navigation Tabs */}
        <div className="flex items-center gap-2 overflow-x-auto custom-scrollbar pt-1">
          {navigation.map((item) => {
            const isActive = location.pathname.startsWith(item.href);
            const Icon = item.icon;

            return (
              <Link
                key={item.name}
                to={item.href}
                className={`flex items-center gap-2.5 px-4 py-2.5 rounded-t-xl text-sm font-medium transition-all whitespace-nowrap border-b-2 ${
                  isActive
                    ? 'bg-rose-500/10 text-rose-400 border-rose-500 shadow-sm font-semibold'
                    : 'text-muted border-transparent hover:text-white hover:bg-white/5'
                }`}
              >
                <Icon size={18} className={isActive ? 'text-rose-400' : 'text-muted'} />
                <span>{item.name}</span>
                {item.count !== undefined && (
                  <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${item.badgeColor}`}>
                    {item.count}
                  </span>
                )}
              </Link>
            );
          })}
        </div>
      </header>

      {/* Content Area */}
      <div className="flex-1 overflow-y-auto p-4 md:p-6 lg:p-8">
        <ErrorBoundary>
          <Outlet />
        </ErrorBoundary>
      </div>
    </div>
  );
};
