import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  Search, 
  AlertCircle, 
  Clock, 
  Eye, 
  CheckCircle2, 
  X, 
  Edit, 
  Calendar as CalendarIcon, 
  Download, 
  RefreshCw, 
  Check, 
  Truck, 
  PackageCheck, 
  Phone, 
  ShoppingBag, 
  FileText,
  ChevronLeft,
  ChevronRight
} from 'lucide-react';
import { Card } from '../../components/ui/Card';
import type { CustomerTicket } from '../../types/customer-tickets';
import { customerTicketsService, DEFAULT_TICKETS_PAGE_SIZE, downloadFileBlob } from '../../services/customerTicketsService';
import { DEFAULT_COURIER_PARTNERS } from '../../config/ticketConfig';
import { DateRangePickerModal, DateRange } from '../../components/ui/DateRangePickerModal';
import { useCustomerTickets } from '../../contexts/CustomerTicketsContext';
import { TicketLoadErrorState } from '../../components/customer-tickets/TicketLoadErrorState';
import toast from 'react-hot-toast';

const PAGE_SIZE = DEFAULT_TICKETS_PAGE_SIZE;

export const ResendTickets: React.FC = () => {
  const navigate = useNavigate();

  // Independent section slice with server-side filtering & pagination
  const { listSlices, loadTicketList, invalidateAndRefreshLoadedSections } = useCustomerTickets();
  const slice = listSlices.resend;
  const { tickets: paginatedTickets, totalCount, totalPages, isRefreshing, hasLoadedOnce, error } = slice;

  const loading = (slice.loading || (!hasLoadedOnce && !error)) && !hasLoadedOnce;

  // Filters state (hydrated from cached slice params so switching tabs preserves state with 0 extra queries)
  const [searchTerm, setSearchTerm] = useState(slice.lastParams.search ?? '');
  const [debouncedSearch, setDebouncedSearch] = useState(slice.lastParams.search ?? '');
  const [statusFilter, setStatusFilter] = useState(slice.lastParams.status ?? '');
  const [courierFilter, setCourierFilter] = useState(slice.lastParams.courierPartner ?? '');
  const [priorityFilter, setPriorityFilter] = useState(slice.lastParams.priority ?? '');
  const [appliedDateRange, setAppliedDateRange] = useState<DateRange | null>(slice.lastParams.dateRange ?? null);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [currentPage, setCurrentPage] = useState(slice.lastParams.page ?? 1);

  // Delivered Confirmation Modal State
  const [deliveringTicket, setDeliveringTicket] = useState<CustomerTicket | null>(null);
  const [deliveryNotes, setDeliveryNotes] = useState('Replacement product delivered successfully to customer.');
  const [isSubmittingDelivery, setIsSubmittingDelivery] = useState(false);

  // View Ticket Modal State
  const [viewingTicket, setViewingTicket] = useState<CustomerTicket | null>(null);
  const [enlargedQrUrl, setEnlargedQrUrl] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = searchTerm.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  useEffect(() => {
    loadTicketList('resend', {
      page: currentPage,
      pageSize: PAGE_SIZE,
      search: debouncedSearch,
      status: statusFilter,
      courierPartner: courierFilter,
      priority: priorityFilter,
      dateRange: appliedDateRange,
    });
  }, [loadTicketList, currentPage, debouncedSearch, statusFilter, courierFilter, priorityFilter, appliedDateRange]);

  const handleApplyDateRange = (newRange: DateRange) => {
    setCurrentPage(1);
    setAppliedDateRange(newRange);
    setShowDatePicker(false);
    toast.success(`Date filter applied: ${newRange.label || 'Custom Range'}`);
  };

  const handleClearDateRange = () => {
    setCurrentPage(1);
    setAppliedDateRange(null);
  };

  const effectivePage = slice.page || currentPage;

  // Helpers
  const formatAmount = (val?: number | null) => {
    if (val === undefined || val === null || isNaN(Number(val))) return '—';
    const num = Number(val);
    return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'Open': return 'bg-blue-500/20 text-blue-400 border-blue-500/30';
      case 'In Progress': return 'bg-amber-500/20 text-amber-400 border-amber-500/30';
      case 'Waiting for Customer': return 'bg-purple-500/20 text-purple-400 border-purple-500/30';
      case 'Waiting for Courier': return 'bg-cyan-500/20 text-cyan-400 border-cyan-500/30';
      case 'Replacement Processing': return 'bg-indigo-500/20 text-indigo-400 border-indigo-500/30';
      case 'Refund Processing': return 'bg-rose-500/20 text-rose-400 border-rose-500/30';
      case 'Resolved': return 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30';
      default: return 'bg-slate-500/20 text-slate-400 border-slate-500/30';
    }
  };

  const getPriorityColor = (priority: string) => {
    switch (priority) {
      case 'Urgent': return 'bg-red-500/20 text-red-400 border border-red-500/30';
      case 'High': return 'bg-orange-500/20 text-orange-400 border border-orange-500/30';
      case 'Medium': return 'bg-amber-500/20 text-amber-400 border border-amber-500/30';
      case 'Low': return 'bg-slate-500/20 text-slate-300 border border-slate-500/30';
      default: return 'bg-slate-500/20 text-slate-300 border border-slate-500/30';
    }
  };

  const getDaysOpen = (ticket: CustomerTicket) => {
    const end = ticket.resolvedAt ? new Date(ticket.resolvedAt) : new Date();
    const start = ticket.createdAt ? new Date(ticket.createdAt) : new Date();
    const diffTime = Math.abs(end.getTime() - start.getTime());
    return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
  };

  const isOverdue = (ticket: CustomerTicket) => {
    if (ticket.status === 'Resolved') return false;
    return getDaysOpen(ticket) > 3;
  };

  const getDateFilterLabel = (): string => {
    if (!appliedDateRange || !appliedDateRange.startDate) return 'Date Range';
    if (appliedDateRange.label) return appliedDateRange.label;
    const start = appliedDateRange.startDate.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' });
    if (!appliedDateRange.endDate || appliedDateRange.startDate.toDateString() === appliedDateRange.endDate.toDateString()) {
      return start;
    }
    const end = appliedDateRange.endDate.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' });
    return `${start} – ${end}`;
  };

  // Open Delivered Confirmation Dialog
  const handleOpenDeliveredModal = (ticket: CustomerTicket) => {
    setDeliveringTicket(ticket);
    setDeliveryNotes('Replacement product delivered successfully to customer.');
  };

  // Confirm Delivered Action
  const handleConfirmDelivered = async () => {
    if (!deliveringTicket || !deliveringTicket.id) return;
    if (isSubmittingDelivery) return;

    try {
      setIsSubmittingDelivery(true);
      toast.loading('Marking ticket as Delivered & Resolved...', { id: 'delivered-toast' });

      const resolvedAtIso = new Date().toISOString();
      const finalNotes = deliveryNotes.trim() || 'Replacement product delivered successfully to customer.';

      await customerTicketsService.updateTicket(deliveringTicket.id, {
        status: 'Resolved',
        resolvedAt: resolvedAtIso,
        resolutionNotes: finalNotes
      });

      toast.success(`Ticket ${deliveringTicket.ticketId} marked as Delivered!`, { id: 'delivered-toast' });
      setDeliveringTicket(null);
      await invalidateAndRefreshLoadedSections({ silent: false });
    } catch (err: any) {
      console.error('Failed to mark delivered:', err);
      toast.error('Failed to update ticket: ' + (err.message || 'Unknown error'), { id: 'delivered-toast' });
    } finally {
      setIsSubmittingDelivery(false);
    }
  };

  const handleDownloadQr = async (ticket: CustomerTicket) => {
    if (!ticket.qrImageUrl) return;
    const toastId = toast.loading('Downloading QR code...');
    try {
      await downloadFileBlob(ticket.qrImageUrl, `Ticket_${ticket.ticketId}_QR.png`);
      toast.success('QR downloaded successfully', { id: toastId });
    } catch {
      toast.error('Failed to download QR code', { id: toastId });
    }
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl font-bold text-white tracking-tight">Resend Products</h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-400 border border-amber-500/30">
              Resolution: Resend Product
            </span>
          </div>
          <p className="text-muted text-sm mt-1">
            Track and dispatch replacement shipments for all tickets requiring product resend.
          </p>
        </div>

        <button
          type="button"
          onClick={() => loadTicketList('resend', slice.lastParams, { force: true })}
          disabled={loading || isRefreshing}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-card border border-border text-sm font-medium text-muted hover:text-white hover:border-primary/40 transition-colors cursor-pointer disabled:opacity-60 self-start sm:self-auto"
          title="Refresh resend products queue"
        >
          <RefreshCw size={15} className={(loading || isRefreshing) ? 'animate-spin text-primary' : ''} />
          <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      {error && hasLoadedOnce && (
        <TicketLoadErrorState
          error={error}
          compact
          onRetry={() => loadTicketList('resend', slice.lastParams, { force: true })}
          isRetrying={isRefreshing}
        />
      )}

      {/* Search and Filters Bar */}
      <Card className="p-4 flex flex-col lg:flex-row gap-4">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" size={18} />
          <input
            type="text"
            placeholder="Search by Name, Order ID, AWB, Phone, Courier..."
            value={searchTerm}
            onChange={(e) => {
              setCurrentPage(1);
              setSearchTerm(e.target.value);
            }}
            className="w-full bg-background border border-border rounded-xl pl-10 pr-4 py-2 text-white text-sm focus:border-primary outline-none"
          />
        </div>
        
        <div className="flex flex-wrap sm:flex-nowrap gap-3">
          {/* Status Filter */}
          <select
            value={statusFilter}
            onChange={(e) => {
              setCurrentPage(1);
              setStatusFilter(e.target.value);
            }}
            className="bg-background border border-border rounded-xl px-4 py-2 text-white text-sm focus:border-primary outline-none"
          >
            <option value="">All Statuses</option>
            <option value="Open">Open</option>
            <option value="In Progress">In Progress</option>
            <option value="Waiting for Customer">Waiting for Customer</option>
            <option value="Waiting for Courier">Waiting for Courier</option>
            <option value="Replacement Processing">Replacement Processing</option>
            <option value="Resolved">Resolved</option>
          </select>

          {/* Courier Filter */}
          <select
            value={courierFilter}
            onChange={(e) => {
              setCurrentPage(1);
              setCourierFilter(e.target.value);
            }}
            className="bg-background border border-border rounded-xl px-4 py-2 text-white text-sm focus:border-primary outline-none"
          >
            <option value="">All Couriers</option>
            {DEFAULT_COURIER_PARTNERS.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>

          {/* Priority Filter */}
          <select
            value={priorityFilter}
            onChange={(e) => {
              setCurrentPage(1);
              setPriorityFilter(e.target.value);
            }}
            className="bg-background border border-border rounded-xl px-4 py-2 text-white text-sm focus:border-primary outline-none"
          >
            <option value="">All Priorities</option>
            <option value="Low">Low</option>
            <option value="Medium">Medium</option>
            <option value="High">High</option>
            <option value="Urgent">Urgent</option>
          </select>

          {/* Date Range Filter Button */}
          {appliedDateRange ? (
            <div className="flex items-center gap-1 bg-primary/10 border border-primary/30 rounded-xl px-3 py-2 text-primary font-semibold text-sm">
              <CalendarIcon size={16} />
              <span>{getDateFilterLabel()}</span>
              <button
                type="button"
                onClick={handleClearDateRange}
                className="ml-1 text-primary/70 hover:text-white transition-colors"
                title="Clear Date Filter"
              >
                <X size={14} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowDatePicker(true)}
              className="flex items-center gap-2 bg-background border border-border hover:border-border/80 rounded-xl px-4 py-2 text-white text-sm transition-colors cursor-pointer"
            >
              <CalendarIcon size={16} className="text-muted" />
              <span>Date Range</span>
            </button>
          )}
        </div>
      </Card>

      {/* Date Range Modal */}
      {showDatePicker && (
        <DateRangePickerModal
          isOpen={showDatePicker}
          initialRange={appliedDateRange}
          onClose={() => setShowDatePicker(false)}
          onApply={handleApplyDateRange}
        />
      )}

      {/* Tickets List */}
      <div className="grid gap-4">
        {loading ? (
          <Card className="p-12 text-center flex flex-col items-center justify-center text-muted">
            <RefreshCw size={36} className="animate-spin text-primary mb-3" />
            <p className="text-sm">Loading resend products queue...</p>
          </Card>
        ) : error && !hasLoadedOnce ? (
          <TicketLoadErrorState
            error={error}
            title="Unable to Load Resend Products"
            onRetry={() => loadTicketList('resend', slice.lastParams, { force: true })}
            isRetrying={loading || isRefreshing}
          />
        ) : paginatedTickets.length === 0 ? (
          <Card className="p-12 text-center flex flex-col items-center text-muted">
            <PackageCheck size={48} className="mb-4 opacity-40 text-amber-400" />
            <h3 className="text-lg font-bold text-white mb-1">
              {searchTerm || statusFilter || courierFilter || priorityFilter || appliedDateRange
                ? 'No Resend Tickets Match Your Filters'
                : 'No Active Resend Product Tickets'}
            </h3>
            <p className="text-sm max-w-md">
              Tickets with Resolution Required set to &quot;Resend Product&quot; will automatically appear here until marked as Delivered.
            </p>
          </Card>
        ) : (
          <>
            {paginatedTickets.map(ticket => (
            <Card 
              key={ticket.id} 
              className="p-5 hover:border-amber-500/40 transition-colors"
            >
              <div className="flex flex-col lg:flex-row justify-between gap-5">
                {/* Main Information Block */}
                <div className="space-y-3.5 flex-1">
                  {/* Top Badges */}
                  <div className="flex items-center gap-3 flex-wrap">
                    <span className="font-bold text-white text-lg tracking-wide">{ticket.ticketId}</span>
                    
                    <span className={`px-2.5 py-1 rounded-md text-xs font-semibold border ${getStatusColor(ticket.status)}`}>
                      {ticket.status}
                    </span>

                    <span className={`px-2.5 py-1 rounded-md text-xs font-semibold ${getPriorityColor(ticket.priority)}`}>
                      {ticket.priority} Priority
                    </span>

                    <span className="px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30 flex items-center gap-1.5">
                      <Truck size={13} className="text-amber-400" />
                      <span>{ticket.subIssue || 'Resend Product'}</span>
                    </span>

                    {isOverdue(ticket) && (
                      <span className="px-2.5 py-1 rounded-md text-xs font-semibold bg-red-500/20 text-red-400 border border-red-500/30 flex items-center gap-1">
                        <Clock size={12} /> Overdue ({getDaysOpen(ticket)}d)
                      </span>
                    )}
                  </div>

                  {/* 5-Column Info Grid */}
                  <div className="grid grid-cols-2 md:grid-cols-5 gap-4 text-sm pt-1">
                    {/* 1. Customer */}
                    <div>
                      <p className="text-muted text-xs mb-1 flex items-center gap-1">
                        <span>Customer</span>
                      </p>
                      <p className="text-white font-medium truncate">{ticket.customerName}</p>
                      <p className="text-xs text-muted flex items-center gap-1 mt-0.5">
                        <Phone size={11} className="text-slate-400" />
                        <span>{ticket.phoneNumber || '—'}</span>
                      </p>
                    </div>

                    {/* 2. Order ID & Amount */}
                    <div>
                      <p className="text-muted text-xs mb-1">Order Details</p>
                      <p className="text-white font-medium font-mono">#{ticket.orderId}</p>
                      <p className="text-xs text-emerald-400 font-semibold mt-0.5">
                        {formatAmount(ticket.amount)}
                      </p>
                    </div>

                    {/* 3. Issue Type & Sub-Issue / Resolution */}
                    <div>
                      <p className="text-muted text-xs mb-1">Issue / Resolution</p>
                      <p className="text-white font-medium">{ticket.issueType}</p>
                      <p className="text-xs text-amber-400 font-semibold mt-0.5 truncate">
                        {ticket.subIssue || 'Resend Product'}
                      </p>
                    </div>

                    {/* 4. Courier & AWB */}
                    <div>
                      <p className="text-muted text-xs mb-1">Courier &amp; AWB</p>
                      <p className="text-white font-medium">{ticket.courierPartner || '—'}</p>
                      <p className="text-xs text-muted font-mono mt-0.5 truncate">
                        AWB: {ticket.awbNumber || '—'}
                      </p>
                    </div>

                    {/* 5. Created Date & Platform */}
                    <div>
                      <p className="text-muted text-xs mb-1">Created Date</p>
                      <p className="text-white font-medium">
                        {new Date(ticket.createdAt).toLocaleDateString()}
                      </p>
                      <p className="text-xs text-muted mt-0.5 truncate">
                        {ticket.platform || 'General'}
                      </p>
                    </div>
                  </div>

                  {/* Issue Description snippet if available */}
                  {ticket.issueDescription && (
                    <p className="text-xs text-muted line-clamp-1 italic bg-background/50 px-3 py-1.5 rounded-lg border border-border/50">
                      "{ticket.issueDescription}"
                    </p>
                  )}
                </div>

                {/* Right Side Actions Block */}
                <div className="flex flex-col justify-between lg:items-end border-t lg:border-t-0 lg:border-l border-border pt-4 lg:pt-0 lg:pl-6 gap-3 min-w-[190px]">
                  <div className="text-xs text-muted lg:text-right space-y-0.5">
                    <p>Status: <strong className="text-white capitalize">{ticket.status}</strong></p>
                    {ticket.status === 'Resolved' && ticket.resolvedAt && (
                      <p className="text-emerald-400 font-medium">
                        Delivered on {new Date(ticket.resolvedAt).toLocaleDateString()}
                      </p>
                    )}
                  </div>

                  {/* Action Buttons: Delivered, View, Edit */}
                  <div className="flex items-center gap-2 flex-wrap">
                    {/* DELIVERED BUTTON */}
                    {ticket.status !== 'Resolved' && (
                      <button
                        type="button"
                        onClick={() => handleOpenDeliveredModal(ticket)}
                        className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs transition-all flex items-center gap-1.5 shadow-md shadow-emerald-600/25 cursor-pointer hover:scale-[1.02] active:scale-[0.98]"
                        title="Mark replacement product as delivered"
                      >
                        <Check size={14} className="stroke-[3]" />
                        <span>Delivered</span>
                      </button>
                    )}

                    {/* VIEW BUTTON */}
                    <button
                      type="button"
                      onClick={() => setViewingTicket(ticket)}
                      className="px-3.5 py-2 rounded-xl bg-blue-500/10 text-blue-400 border border-blue-500/30 hover:bg-blue-500/20 transition-colors text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                      title="View Ticket Details"
                    >
                      <Eye size={14} />
                      <span>View</span>
                    </button>

                    {/* EDIT BUTTON */}
                    <button
                      type="button"
                      onClick={() => navigate(`/tickets/${ticket.id}`)}
                      className="px-3 py-2 rounded-xl bg-slate-500/10 text-slate-300 border border-slate-500/30 hover:bg-slate-500/20 transition-colors text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                      title="Edit Ticket"
                    >
                      <Edit size={14} />
                      <span>Edit</span>
                    </button>
                  </div>
                </div>
              </div>
            </Card>
          ))}
            {totalPages > 1 && (
              <div className="flex items-center justify-between pt-2 text-xs text-muted">
                <span>
                  Showing {(effectivePage - 1) * PAGE_SIZE + 1}–{Math.min(effectivePage * PAGE_SIZE, totalCount)} of {totalCount} tickets
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={effectivePage <= 1 || isRefreshing}
                    onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-card border border-border text-white hover:border-primary/50 disabled:opacity-40 cursor-pointer"
                  >
                    <ChevronLeft size={14} /> Previous
                  </button>
                  <span className="px-2 font-medium text-white">Page {effectivePage} / {totalPages}</span>
                  <button
                    type="button"
                    disabled={effectivePage >= totalPages || isRefreshing}
                    onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-card border border-border text-white hover:border-primary/50 disabled:opacity-40 cursor-pointer"
                  >
                    Next <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* ================= MODAL 1: DELIVERED CONFIRMATION DIALOG ================= */}
      {deliveringTicket && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-card border border-border rounded-2xl max-w-lg w-full p-6 shadow-2xl animate-in fade-in zoom-in-95 duration-200 space-y-5">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-border pb-3.5">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                  <PackageCheck size={22} />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-white tracking-tight">Confirm Product Delivery</h3>
                  <p className="text-xs text-muted">Ticket {deliveringTicket.ticketId} &bull; Order #{deliveringTicket.orderId}</p>
                </div>
              </div>
              <button 
                type="button"
                onClick={() => !isSubmittingDelivery && setDeliveringTicket(null)}
                disabled={isSubmittingDelivery}
                className="p-1.5 rounded-lg text-muted hover:text-white hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-50"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="space-y-4 text-sm">
              <div className="bg-background/80 border border-border rounded-xl p-4 space-y-2.5">
                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <span className="text-muted block">Customer:</span>
                    <strong className="text-white font-medium">{deliveringTicket.customerName}</strong>
                    <span className="text-slate-400 block font-mono">{deliveringTicket.phoneNumber}</span>
                  </div>
                  <div>
                    <span className="text-muted block">Order ID:</span>
                    <strong className="text-white font-medium font-mono">#{deliveringTicket.orderId}</strong>
                    {deliveringTicket.amount !== undefined && deliveringTicket.amount !== null && (
                      <span className="text-emerald-400 font-semibold block">{formatAmount(deliveringTicket.amount)}</span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs pt-2 border-t border-border/60">
                  <div>
                    <span className="text-muted block">Courier Partner:</span>
                    <span className="text-white font-medium">{deliveringTicket.courierPartner || 'N/A'}</span>
                  </div>
                  <div>
                    <span className="text-muted block">AWB Number:</span>
                    <span className="text-white font-mono">{deliveringTicket.awbNumber || '—'}</span>
                  </div>
                </div>

                <div className="pt-2 border-t border-border/60 text-xs">
                  <span className="text-muted block">Resolution Required / Issue:</span>
                  <span className="text-amber-400 font-semibold">{deliveringTicket.issueType} &rarr; {deliveringTicket.subIssue || 'Resend Product'}</span>
                </div>
              </div>

              {/* Confirmation statement */}
              <div className="p-3 bg-emerald-500/10 border border-emerald-500/25 rounded-xl text-xs text-emerald-300 leading-relaxed">
                Confirming delivery will mark Ticket <strong>{deliveringTicket.ticketId}</strong> as <strong>Resolved</strong>. It will be removed from the active Resend Products queue and will remain accessible under <strong>Resolved Tickets</strong>.
              </div>

              {/* Delivery Notes */}
              <div>
                <label className="block text-xs font-semibold text-white mb-1">
                  Delivery / Resolution Notes
                </label>
                <textarea
                  rows={2}
                  value={deliveryNotes}
                  onChange={(e) => setDeliveryNotes(e.target.value)}
                  placeholder="Notes about the replacement delivery..."
                  className="w-full bg-background border border-border rounded-xl p-3 text-white text-xs focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 outline-none transition-all resize-none"
                />
              </div>
            </div>

            {/* Modal Actions */}
            <div className="flex items-center justify-end gap-3 pt-3 border-t border-border">
              <button
                type="button"
                onClick={() => setDeliveringTicket(null)}
                disabled={isSubmittingDelivery}
                className="px-4 py-2 rounded-xl border border-border text-slate-300 hover:text-white hover:bg-white/5 transition-colors text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>

              <button
                type="button"
                onClick={handleConfirmDelivered}
                disabled={isSubmittingDelivery}
                className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs transition-all flex items-center gap-2 cursor-pointer shadow-lg shadow-emerald-600/25 disabled:opacity-50"
              >
                {isSubmittingDelivery ? (
                  <>
                    <RefreshCw size={14} className="animate-spin" />
                    <span>Updating...</span>
                  </>
                ) : (
                  <>
                    <Check size={16} className="stroke-[3]" />
                    <span>Confirm Delivered</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL 2: VIEW TICKET DETAILS ================= */}
      {viewingTicket && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-card border border-border rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl animate-in fade-in zoom-in-95 duration-200">
            {/* Header */}
            <div className="p-5 border-b border-border flex items-center justify-between bg-card/50 rounded-t-2xl">
              <div className="flex items-center gap-3">
                <span className="font-bold text-white text-xl">{viewingTicket.ticketId}</span>
                <span className={`px-2.5 py-1 rounded-md text-xs font-semibold border ${getStatusColor(viewingTicket.status)}`}>
                  {viewingTicket.status}
                </span>
                <span className={`px-2.5 py-1 rounded-md text-xs font-semibold ${getPriorityColor(viewingTicket.priority)}`}>
                  {viewingTicket.priority} Priority
                </span>
              </div>
              <button 
                type="button"
                onClick={() => setViewingTicket(null)} 
                className="p-1 rounded-lg text-muted hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            {/* Scrollable Content */}
            <div className="p-6 overflow-y-auto space-y-5 text-sm flex-1 custom-scrollbar">
              {/* Customer & Order Information */}
              <div className="grid grid-cols-2 md:grid-cols-3 gap-4 bg-background/50 p-4 rounded-xl border border-border">
                <div>
                  <p className="text-muted text-xs mb-1">Customer Name</p>
                  <p className="text-white font-medium">{viewingTicket.customerName}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">Phone Number</p>
                  <p className="text-white font-medium">{viewingTicket.phoneNumber || '—'}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">Platform</p>
                  <p className="text-white font-medium">{viewingTicket.platform || 'General'}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">Order ID</p>
                  <p className="text-white font-medium font-mono">#{viewingTicket.orderId}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">Order Date</p>
                  <p className="text-white font-medium">{viewingTicket.orderDate || '—'}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">Order Amount</p>
                  <p className="text-emerald-400 font-bold">{formatAmount(viewingTicket.amount)}</p>
                </div>
              </div>

              {/* Logistics & Location */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 bg-background/50 p-4 rounded-xl border border-border">
                <div>
                  <p className="text-muted text-xs mb-1">Courier Partner</p>
                  <p className="text-white font-medium">{viewingTicket.courierPartner || '—'}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">AWB Number</p>
                  <p className="text-white font-mono">{viewingTicket.awbNumber || '—'}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">City</p>
                  <p className="text-white font-medium">{viewingTicket.city || '—'}</p>
                </div>
                <div>
                  <p className="text-muted text-xs mb-1">State</p>
                  <p className="text-white font-medium">{viewingTicket.state || '—'}</p>
                </div>
              </div>

              {/* Issue Details */}
              <div className="bg-background/50 p-4 rounded-xl border border-border space-y-2">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="text-xs text-muted block">Issue Category</span>
                    <strong className="text-white">{viewingTicket.issueType}</strong>
                  </div>
                  <div>
                    <span className="text-xs text-muted block text-right">Sub-Issue</span>
                    <span className="text-amber-400 font-bold">{viewingTicket.subIssue || 'Resend Product'}</span>
                  </div>
                </div>

                {viewingTicket.issueDescription && (
                  <div className="pt-2 border-t border-border/60">
                    <span className="text-xs text-muted block mb-1">Description</span>
                    <p className="text-slate-200 text-xs whitespace-pre-wrap">{viewingTicket.issueDescription}</p>
                  </div>
                )}
              </div>

              {/* QR Image if available */}
              {viewingTicket.qrImageUrl && (
                <div className="bg-background/50 p-4 rounded-xl border border-border space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-white">Customer QR Code</p>
                    <button
                      type="button"
                      onClick={() => handleDownloadQr(viewingTicket)}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary border border-primary/30 text-xs font-semibold transition-colors cursor-pointer"
                    >
                      <Download size={13} />
                      <span>Download QR</span>
                    </button>
                  </div>
                  <img
                    src={viewingTicket.qrImageUrl}
                    alt="Customer QR"
                    onClick={() => setEnlargedQrUrl(viewingTicket.qrImageUrl || null)}
                    className="w-32 h-32 rounded-xl object-contain border border-border bg-black cursor-pointer hover:opacity-90 transition-opacity"
                  />
                </div>
              )}

              {/* Resolution Notes if Resolved */}
              {viewingTicket.status === 'Resolved' && (
                <div className="bg-emerald-500/10 border border-emerald-500/25 p-4 rounded-xl space-y-1.5">
                  <div className="flex items-center gap-2 text-emerald-400">
                    <CheckCircle2 size={16} />
                    <strong className="text-xs uppercase tracking-wider">Resolution Recorded</strong>
                  </div>
                  {viewingTicket.resolvedAt && (
                    <p className="text-xs text-muted">
                      Resolved Date: <span className="text-white font-medium">{new Date(viewingTicket.resolvedAt).toLocaleString()}</span>
                    </p>
                  )}
                  {viewingTicket.resolutionNotes && (
                    <p className="text-xs text-slate-200 pt-1">
                      Notes: {viewingTicket.resolutionNotes}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="p-4 border-t border-border flex justify-end gap-3 bg-card/50 rounded-b-2xl">
              {viewingTicket.status !== 'Resolved' && (
                <button
                  type="button"
                  onClick={() => {
                    const t = viewingTicket;
                    setViewingTicket(null);
                    handleOpenDeliveredModal(t);
                  }}
                  className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs transition-colors flex items-center gap-2 cursor-pointer shadow-md shadow-emerald-600/20"
                >
                  <Check size={16} className="stroke-[3]" />
                  <span>Delivered</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setViewingTicket(null)}
                className="px-6 py-2 rounded-xl bg-slate-700 hover:bg-slate-600 text-white font-medium text-xs transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Enlarged QR Lightbox */}
      {enlargedQrUrl && (
        <div
          className="fixed inset-0 bg-black/85 backdrop-blur-md z-[70] flex items-center justify-center p-4"
          onClick={() => setEnlargedQrUrl(null)}
        >
          <div
            className="relative max-w-lg max-h-[85vh] bg-card border border-border rounded-2xl p-4 shadow-2xl animate-in fade-in zoom-in-95 duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3 mb-3">
              <h4 className="text-sm font-bold text-white">Customer QR Code</h4>
              <button
                type="button"
                onClick={() => setEnlargedQrUrl(null)}
                className="p-1 rounded-lg text-muted hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <img
              src={enlargedQrUrl}
              alt="Customer QR Code Full"
              className="max-w-full max-h-[65vh] rounded-xl object-contain mx-auto border border-border bg-black"
            />
          </div>
        </div>
      )}
    </div>
  );
};
