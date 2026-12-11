import { supabase } from '../lib/supabase';
import type { CustomerTicket, CustomCourierPartnerRecord, CustomIssueTypeRecord, CustomSubIssueRecord } from '../types/customer-tickets';
import { logActivity } from './activityService';
import { isResendProductTicket } from '../config/ticketConfig';
import type { DateRange } from '../components/ui/DateRangePickerModal';

export const TICKET_REQUEST_TIMEOUT_MS = 15000;
export const DEFAULT_TICKETS_PAGE_SIZE = 50;
const TICKET_ANALYTICS_CHUNK_SIZE = 1000;
const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Explicit minimal column projections (never over-fetch `select('*')` for analytics, counts, or list views).
 */
export const TICKET_ANALYTICS_COLUMNS =
  'id, status, issue_type, sub_issue, state, courier_partner, created_at, resolved_at';

export const TICKET_LIST_COLUMNS =
  'id, ticket_id, customer_name, phone_number, platform, order_id, order_date, awb_number, courier_partner, state, city, issue_type, sub_issue, issue_description, priority, status, created_at, updated_at, resolved_at, resolution_notes, qr_image_url, amount, payment_proof_url, payment_proof_name';

export const RESEND_SUB_ISSUE_OR_FILTER = 'sub_issue.ilike.resend%,sub_issue.ilike.%resend product%';
export const NON_RESEND_SUB_ISSUE_OR_FILTER = 'sub_issue.is.null,and(sub_issue.not.ilike.resend%,sub_issue.not.ilike.%resend product%)';

export interface TicketListQueryParams {
  category: 'open' | 'resend' | 'resolved';
  page?: number;
  pageSize?: number;
  search?: string;
  status?: string;
  issueType?: string;
  priority?: string;
  courierPartner?: string;
  resolutionFilter?: string;
  dateRange?: DateRange | null;
}

export interface TicketListPageResult {
  tickets: CustomerTicket[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface TicketCategoryCounts {
  total: number;
  open: number;
  resend: number;
  resolved: number;
}

export interface TicketAnalyticsRow {
  id?: number;
  status: string;
  issueType: string;
  subIssue?: string;
  state?: string;
  courierPartner?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface TicketErrorState {
  message: string;
  technicalDetails: string;
  code?: string;
  isTimeout: boolean;
  timestamp: string;
}

export class TicketRequestTimeoutError extends Error {
  public readonly isTimeout = true;
  public readonly code = 'REQUEST_TIMEOUT';
  public readonly label: string;
  public readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`Request "${label}" timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
    this.name = 'TicketRequestTimeoutError';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

export const formatTicketError = (err: unknown, contextLabel = 'load customer tickets'): TicketErrorState => {
  const timestamp = new Date().toISOString();
  const anyErr = err as any;
  const rawMessage = String(anyErr?.message || anyErr?.error_description || err || 'Unknown error');
  const code = anyErr?.code ? String(anyErr.code) : undefined;
  const details = anyErr?.details ? String(anyErr.details) : '';
  const hint = anyErr?.hint ? String(anyErr.hint) : '';
  const lower = rawMessage.toLowerCase();

  const isTimeout =
    Boolean(anyErr?.isTimeout) ||
    anyErr?.name === 'TicketRequestTimeoutError' ||
    anyErr?.name === 'AbortError' ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborted');

  let message: string;
  if (code === 'PGRST003' || lower.includes('acquiring connection from connection pool')) {
    message = `Unable to ${contextLabel}: the Supabase database connection pool is exhausted (PGRST003). Please retry shortly or restart/inspect active connections in the Supabase Dashboard.`;
  } else if (isTimeout) {
    message = `Unable to ${contextLabel}: the database request timed out after ${Math.round(TICKET_REQUEST_TIMEOUT_MS / 1000)}s. The database connection pool may be saturated or unresponsive.`;
  } else if (code === '42501' || lower.includes('permission denied') || lower.includes('row-level security')) {
    message = `Access denied while trying to ${contextLabel}. Please verify your account permissions or sign in again.`;
  } else if (code === 'PGRST205' || code === '42P01' || lower.includes('could not find the table')) {
    message = `Customer tickets database table is unavailable. Please contact your administrator.`;
  } else if (lower.includes('failed to fetch') || lower.includes('network') || lower.includes('err_internet_disconnected')) {
    message = `Network error while trying to ${contextLabel}. Please check your internet connection and retry.`;
  } else {
    message = `Failed to ${contextLabel}: ${rawMessage}`;
  }

  const techParts = [
    code ? `Code: ${code}` : null,
    `Message: ${rawMessage}`,
    details ? `Details: ${details}` : null,
    hint ? `Hint: ${hint}` : null,
  ].filter(Boolean);

  return {
    message,
    technicalDetails: techParts.join(' | '),
    code,
    isTimeout,
    timestamp,
  };
};

const runWithTimeout = async <T>(
  operation: (signal: AbortSignal) => Promise<T>,
  label: string,
  timeoutMs = TICKET_REQUEST_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<T> => {
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      const abortErr = new Error(`Request "${label}" was cancelled.`);
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new TicketRequestTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation(controller.signal), timeoutPromise]);
  } catch (err: any) {
    if (timedOut) {
      throw new TicketRequestTimeoutError(label, timeoutMs);
    }
    if (externallyAborted) {
      const abortErr = new Error(`Request "${label}" was cancelled.`);
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (err?.name === 'AbortError') {
      throw new TicketRequestTimeoutError(label, timeoutMs);
    }
    throw err;
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
};

// In-flight deduplication & metadata caches
let inFlightAllTickets: Promise<CustomerTicket[]> | null = null;
let inFlightTicketCounts: Promise<TicketCategoryCounts> | null = null;
let inFlightDashboardAnalytics: Promise<CustomerTicketDashboardAnalytics> | null = null;

interface CustomCategoriesPayload {
  customIssueTypes: CustomIssueTypeRecord[];
  customSubIssues: Array<CustomSubIssueRecord & { issueTypeName?: string }>;
}

let cachedCustomCategories: { data: CustomCategoriesPayload; fetchedAt: number } | null = null;
let inFlightCustomCategories: Promise<CustomCategoriesPayload> | null = null;

let cachedCustomCouriers: { data: CustomCourierPartnerRecord[]; fetchedAt: number } | null = null;
let inFlightCustomCouriers: Promise<CustomCourierPartnerRecord[]> | null = null;

export const invalidateTicketMetadataCache = () => {
  cachedCustomCategories = null;
  cachedCustomCouriers = null;
};

export interface CustomerTicketDashboardAnalytics {
  totalTickets: number;
  openTickets: number;
  resendTickets: number;
  inProgressTickets: number;
  resolvedTickets: number;
  overdueTickets: number;
  todaysNewTickets: number;
  avgResolutionDays: number;
  replacementCount: number;
  refundCount: number;
  damagedCount: number;
  deliveryDelayCount: number;
  issueTypeCount: Record<string, number>;
  stateWiseCount: Record<string, number>;
  courierPartnerCount: Record<string, number>;
  analyticsRows: TicketAnalyticsRow[];
}

export const EMPTY_DASHBOARD_ANALYTICS: CustomerTicketDashboardAnalytics = {
  totalTickets: 0,
  openTickets: 0,
  resendTickets: 0,
  inProgressTickets: 0,
  resolvedTickets: 0,
  overdueTickets: 0,
  todaysNewTickets: 0,
  avgResolutionDays: 0,
  replacementCount: 0,
  refundCount: 0,
  damagedCount: 0,
  deliveryDelayCount: 0,
  issueTypeCount: {},
  stateWiseCount: {},
  courierPartnerCount: {},
  analyticsRows: [],
};

const mapAnalyticsRowFromDb = (dbObj: any): TicketAnalyticsRow => ({
  id: dbObj.id,
  status: dbObj.status || 'Open',
  issueType: dbObj.issue_type || '',
  subIssue: dbObj.sub_issue || undefined,
  state: dbObj.state || undefined,
  courierPartner: dbObj.courier_partner || undefined,
  createdAt: dbObj.created_at || '',
  resolvedAt: dbObj.resolved_at || undefined,
});

export const computeDashboardAnalytics = (
  rows: Array<CustomerTicket | TicketAnalyticsRow>
): CustomerTicketDashboardAnalytics => {
  const now = new Date();

  const totalTickets = rows.length;
  const openTickets = rows.filter(t => t.status !== 'Resolved' && !isResendProductTicket(t)).length;
  const resendTickets = rows.filter(t => t.status !== 'Resolved' && isResendProductTicket(t)).length;
  const inProgressTickets = rows.filter(t => t.status === 'In Progress').length;
  const resolvedTickets = rows.filter(t => t.status === 'Resolved').length;

  const overdueTickets = rows.filter(t => {
    if (t.status === 'Resolved' || !t.createdAt) return false;
    const createdDate = new Date(t.createdAt);
    if (isNaN(createdDate.getTime())) return false;
    const diffTime = Math.abs(now.getTime() - createdDate.getTime());
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    return diffDays > 3;
  }).length;

  const today = now.toISOString().split('T')[0];
  const todaysNewTickets = rows.filter(t => (t.createdAt || '').startsWith(today)).length;

  const replacementCount = rows.filter(t => t.issueType === 'Replacement').length;
  const refundCount = rows.filter(t => t.issueType === 'Refund').length;
  const damagedCount = rows.filter(t => t.issueType === 'Damaged Product').length;
  const deliveryDelayCount = rows.filter(t => t.issueType === 'Delivery Delay').length;

  const resolvedT = rows.filter(t => t.status === 'Resolved' && t.resolvedAt && t.createdAt);
  let avgResolutionDays = 0;
  if (resolvedT.length > 0) {
    let totalDays = 0;
    let validCount = 0;
    resolvedT.forEach(t => {
      const cDate = new Date(t.createdAt);
      const rDate = new Date(t.resolvedAt!);
      if (!isNaN(cDate.getTime()) && !isNaN(rDate.getTime())) {
        const diffTime = Math.abs(rDate.getTime() - cDate.getTime());
        totalDays += Math.ceil(diffTime / (1000 * 60 * 60 * 24));
        validCount++;
      }
    });
    if (validCount > 0) {
      avgResolutionDays = Math.round((totalDays / validCount) * 10) / 10;
    }
  }

  const issueTypeCount = rows.reduce((acc, t) => {
    const key = t.issueType || 'Unspecified';
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const stateWiseCount = rows.reduce((acc, t) => {
    const key = t.state?.trim() || 'Unknown';
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const courierPartnerCount = rows.reduce((acc, t) => {
    const key = t.courierPartner?.trim() || 'Unknown';
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const analyticsRows: TicketAnalyticsRow[] = rows.map(t => ({
    id: t.id,
    status: t.status,
    issueType: t.issueType,
    subIssue: t.subIssue,
    state: t.state,
    courierPartner: t.courierPartner,
    createdAt: t.createdAt,
    resolvedAt: t.resolvedAt,
  }));

  return {
    totalTickets,
    openTickets,
    resendTickets,
    inProgressTickets,
    resolvedTickets,
    overdueTickets,
    todaysNewTickets,
    avgResolutionDays,
    replacementCount,
    refundCount,
    damagedCount,
    deliveryDelayCount,
    issueTypeCount,
    stateWiseCount,
    courierPartnerCount,
    analyticsRows,
  };
};

const normalizeDate = (val?: string | null): string | null => {
  if (!val || typeof val !== 'string' || !val.trim()) return null;
  return val.trim();
};

const mapToDb = (ticket: Partial<CustomerTicket>) => {
  const dbObj: any = {};
  if (ticket.id !== undefined) dbObj.id = ticket.id;
  if (ticket.ticketId !== undefined) dbObj.ticket_id = ticket.ticketId;
  if (ticket.customerName !== undefined) dbObj.customer_name = ticket.customerName;
  if (ticket.phoneNumber !== undefined) dbObj.phone_number = ticket.phoneNumber;
  if (ticket.orderId !== undefined) dbObj.order_id = ticket.orderId;
  if (ticket.orderDate !== undefined) dbObj.order_date = normalizeDate(ticket.orderDate);
  if (ticket.awbNumber !== undefined) dbObj.awb_number = ticket.awbNumber?.trim() || null;
  if (ticket.courierPartner !== undefined) dbObj.courier_partner = ticket.courierPartner?.trim() || null;
  if (ticket.state !== undefined) dbObj.state = ticket.state?.trim() || null;
  if (ticket.city !== undefined) dbObj.city = ticket.city?.trim() || null;
  if (ticket.issueType !== undefined) dbObj.issue_type = ticket.issueType;
  if (ticket.subIssue !== undefined) dbObj.sub_issue = ticket.subIssue?.trim() || null;
  if (ticket.issueDescription !== undefined) dbObj.issue_description = ticket.issueDescription?.trim() || null;
  if (ticket.priority !== undefined) dbObj.priority = ticket.priority;
  if (ticket.status !== undefined) dbObj.status = ticket.status;
  if (ticket.createdAt !== undefined) dbObj.created_at = normalizeDate(ticket.createdAt);
  if (ticket.updatedAt !== undefined) dbObj.updated_at = normalizeDate(ticket.updatedAt);
  if (ticket.resolvedAt !== undefined) dbObj.resolved_at = normalizeDate(ticket.resolvedAt);
  if (ticket.resolutionNotes !== undefined) dbObj.resolution_notes = ticket.resolutionNotes;
  if (ticket.internalNotes !== undefined) dbObj.internal_notes = ticket.internalNotes;
  if (ticket.qrImageUrl !== undefined) dbObj.qr_image_url = ticket.qrImageUrl || null;
  if (ticket.amount !== undefined) {
    dbObj.amount = ticket.amount !== null && !isNaN(Number(ticket.amount)) ? Number(ticket.amount) : null;
  }
  if (ticket.platform !== undefined) {
    dbObj.platform = ticket.platform?.trim() || null;
  }
  if (ticket.paymentProofUrl !== undefined) dbObj.payment_proof_url = ticket.paymentProofUrl || null;
  if (ticket.paymentProofName !== undefined) dbObj.payment_proof_name = ticket.paymentProofName || null;
  return dbObj;
};

export const notifyTicketsChanged = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('customer_tickets_updated'));
  }
};

const mapFromDb = (dbObj: any): CustomerTicket => {
  return {
    id: dbObj.id,
    ticketId: dbObj.ticket_id,
    customerName: dbObj.customer_name,
    phoneNumber: dbObj.phone_number,
    platform: dbObj.platform || undefined,
    orderId: dbObj.order_id,
    orderDate: dbObj.order_date || '',
    awbNumber: dbObj.awb_number,
    courierPartner: dbObj.courier_partner,
    state: dbObj.state,
    city: dbObj.city,
    issueType: dbObj.issue_type,
    subIssue: dbObj.sub_issue || undefined,
    issueDescription: dbObj.issue_description,
    priority: dbObj.priority,
    status: dbObj.status,
    createdAt: dbObj.created_at || '',
    updatedAt: dbObj.updated_at || '',
    resolvedAt: dbObj.resolved_at || undefined,
    resolutionNotes: dbObj.resolution_notes,
    internalNotes: dbObj.internal_notes,
    qrImageUrl: dbObj.qr_image_url || null,
    amount: dbObj.amount !== undefined && dbObj.amount !== null ? Number(dbObj.amount) : undefined,
    paymentProofUrl: dbObj.payment_proof_url || null,
    paymentProofName: dbObj.payment_proof_name || null
  };
};

const sanitizePostgrestSearchTerm = (raw: string): string =>
  raw
    .trim()
    .replace(/[(),*"%\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export const customerTicketsService = {
  /**
   * Lightweight zero-row HEAD exact-count queries for navigation badge counts.
   * Avoids downloading any row payloads just to compute tab counts.
   */
  async getTicketCounts(options?: {
    force?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<TicketCategoryCounts> {
    const force = options?.force ?? false;
    const timeoutMs = options?.timeoutMs ?? TICKET_REQUEST_TIMEOUT_MS;

    if (!force && !options?.signal && inFlightTicketCounts) {
      return inFlightTicketCounts;
    }

    const fetchPromise = runWithTimeout(async (signal) => {
      const [activeRes, resendRes, resolvedRes] = await Promise.all([
        supabase
          .from('customer_tickets')
          .select('id', { count: 'exact', head: true })
          .neq('status', 'Resolved')
          .abortSignal(signal),
        supabase
          .from('customer_tickets')
          .select('id', { count: 'exact', head: true })
          .neq('status', 'Resolved')
          .or(RESEND_SUB_ISSUE_OR_FILTER)
          .abortSignal(signal),
        supabase
          .from('customer_tickets')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'Resolved')
          .abortSignal(signal),
      ]);

      if (activeRes.error) throw activeRes.error;
      if (resendRes.error) throw resendRes.error;
      if (resolvedRes.error) throw resolvedRes.error;

      const activeTotal = activeRes.count ?? 0;
      const resend = resendRes.count ?? 0;
      const resolved = resolvedRes.count ?? 0;
      const open = Math.max(0, activeTotal - resend);

      return {
        total: activeTotal + resolved,
        open,
        resend,
        resolved,
      };
    }, 'fetch ticket category counts', timeoutMs, options?.signal).finally(() => {
      if (inFlightTicketCounts === fetchPromise) {
        inFlightTicketCounts = null;
      }
    });

    if (!options?.signal) {
      inFlightTicketCounts = fetchPromise;
    }
    return fetchPromise;
  },

  /**
   * Server-side filtered, paginated ticket query using explicit minimal column projection.
   * Never downloads the entire table when browsing Open, Resend, or Resolved tabs.
   */
  async getTicketsPage(
    params: TicketListQueryParams,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<TicketListPageResult> {
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.max(1, params.pageSize ?? DEFAULT_TICKETS_PAGE_SIZE);
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    const timeoutMs = options?.timeoutMs ?? TICKET_REQUEST_TIMEOUT_MS;

    const categoryLabel =
      params.category === 'open'
        ? 'open tickets'
        : params.category === 'resend'
          ? 'resend product tickets'
          : 'resolved tickets';

    return runWithTimeout(async (signal) => {
      let query = supabase
        .from('customer_tickets')
        .select(TICKET_LIST_COLUMNS, { count: 'exact' });

      // Category-specific canonical filter
      if (params.category === 'open') {
        query = query
          .neq('status', 'Resolved')
          .or(NON_RESEND_SUB_ISSUE_OR_FILTER);
      } else if (params.category === 'resend') {
        query = query
          .neq('status', 'Resolved')
          .or(RESEND_SUB_ISSUE_OR_FILTER);
      } else {
        query = query.eq('status', 'Resolved');
      }

      // Server-side attribute filters
      if (params.status) {
        query = query.eq('status', params.status);
      }
      if (params.issueType) {
        query = query.eq('issue_type', params.issueType);
      }
      if (params.priority) {
        query = query.eq('priority', params.priority);
      }
      if (params.courierPartner) {
        query = query.eq('courier_partner', params.courierPartner);
      }

      // Resolution type filter (used on Resolved Tickets)
      if (params.resolutionFilter === 'Resend Product') {
        query = query.or(RESEND_SUB_ISSUE_OR_FILTER);
      } else if (params.resolutionFilter === 'Refund Amount') {
        query = query
          .or('sub_issue.ilike.refund%,sub_issue.ilike.refund amount')
          .or(NON_RESEND_SUB_ISSUE_OR_FILTER);
      }

      // Date range filter
      if (params.dateRange?.startDate) {
        query = query.gte('created_at', params.dateRange.startDate.toISOString());
      }
      if (params.dateRange?.endDate) {
        query = query.lte('created_at', params.dateRange.endDate.toISOString());
      }

      // Server-side search across key customer/order/shipment fields
      const safeSearch = params.search ? sanitizePostgrestSearchTerm(params.search) : '';
      if (safeSearch) {
        const pattern = `*${safeSearch}*`;
        query = query.or(
          [
            `ticket_id.ilike.${pattern}`,
            `customer_name.ilike.${pattern}`,
            `order_id.ilike.${pattern}`,
            `awb_number.ilike.${pattern}`,
            `phone_number.ilike.${pattern}`,
            `courier_partner.ilike.${pattern}`,
            `platform.ilike.${pattern}`,
            `sub_issue.ilike.${pattern}`,
            `issue_type.ilike.${pattern}`,
            `state.ilike.${pattern}`,
            `city.ilike.${pattern}`,
          ].join(',')
        );
      }

      const { data, error, count } = await query
        .order('created_at', { ascending: false })
        .range(from, to)
        .abortSignal(signal);

      if (error) throw error;

      const totalCount = count ?? (data?.length || 0);
      const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

      return {
        tickets: (data || []).map(mapFromDb),
        totalCount,
        page,
        pageSize,
        totalPages,
      };
    }, `fetch ${categoryLabel} (page ${page})`, timeoutMs, options?.signal);
  },

  async getAllTickets(options?: { force?: boolean; timeoutMs?: number }) {
    const force = options?.force ?? false;
    const timeoutMs = options?.timeoutMs ?? TICKET_REQUEST_TIMEOUT_MS;

    if (!force && inFlightAllTickets) {
      return inFlightAllTickets;
    }

    const fetchPromise = runWithTimeout(async (signal) => {
      const allRows: any[] = [];
      let from = 0;

      while (true) {
        const to = from + TICKET_ANALYTICS_CHUNK_SIZE - 1;
        const { data, error } = await supabase
          .from('customer_tickets')
          .select(TICKET_LIST_COLUMNS)
          .order('created_at', { ascending: false })
          .range(from, to)
          .abortSignal(signal);

        if (error) throw error;

        const batch = data || [];
        allRows.push(...batch);

        if (batch.length < TICKET_ANALYTICS_CHUNK_SIZE) {
          break;
        }
        from += TICKET_ANALYTICS_CHUNK_SIZE;
      }

      return allRows.map(mapFromDb);
    }, 'fetch all customer tickets', timeoutMs).finally(() => {
      if (inFlightAllTickets === fetchPromise) {
        inFlightAllTickets = null;
      }
    });

    inFlightAllTickets = fetchPromise;
    return fetchPromise;
  },

  async getOpenTickets(timeoutMs = TICKET_REQUEST_TIMEOUT_MS) {
    return runWithTimeout(async (signal) => {
      const { data, error } = await supabase
        .from('customer_tickets')
        .select(TICKET_LIST_COLUMNS)
        .neq('status', 'Resolved')
        .or(NON_RESEND_SUB_ISSUE_OR_FILTER)
        .order('created_at', { ascending: false })
        .abortSignal(signal);
      if (error) throw error;
      return (data || []).map(mapFromDb);
    }, 'fetch open tickets', timeoutMs);
  },

  async getResolvedTickets(timeoutMs = TICKET_REQUEST_TIMEOUT_MS) {
    return runWithTimeout(async (signal) => {
      const { data, error } = await supabase
        .from('customer_tickets')
        .select(TICKET_LIST_COLUMNS)
        .eq('status', 'Resolved')
        .order('created_at', { ascending: false })
        .abortSignal(signal);
      if (error) throw error;
      return (data || []).map(mapFromDb);
    }, 'fetch resolved tickets', timeoutMs);
  },

  async getResendTickets(dateRange?: DateRange | null, timeoutMs = TICKET_REQUEST_TIMEOUT_MS) {
    return runWithTimeout(async (signal) => {
      let query = supabase
        .from('customer_tickets')
        .select(TICKET_LIST_COLUMNS)
        .neq('status', 'Resolved')
        .or(RESEND_SUB_ISSUE_OR_FILTER)
        .order('created_at', { ascending: false })
        .abortSignal(signal);

      if (dateRange?.startDate) {
        query = query.gte('created_at', dateRange.startDate.toISOString());
      }
      if (dateRange?.endDate) {
        query = query.lte('created_at', dateRange.endDate.toISOString());
      }

      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map(mapFromDb);
    }, 'fetch resend product tickets', timeoutMs);
  },

  async getDeliveredResendTickets(dateRange?: DateRange | null, timeoutMs = TICKET_REQUEST_TIMEOUT_MS) {
    return runWithTimeout(async (signal) => {
      let query = supabase
        .from('customer_tickets')
        .select(TICKET_LIST_COLUMNS)
        .eq('status', 'Resolved')
        .or(RESEND_SUB_ISSUE_OR_FILTER)
        .order('resolved_at', { ascending: false })
        .abortSignal(signal);

      if (dateRange?.startDate) {
        query = query.gte('created_at', dateRange.startDate.toISOString());
      }
      if (dateRange?.endDate) {
        query = query.lte('created_at', dateRange.endDate.toISOString());
      }

      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map(mapFromDb);
    }, 'fetch delivered resend tickets', timeoutMs);
  },

  async getTicketById(id: number, timeoutMs = TICKET_REQUEST_TIMEOUT_MS) {
    return runWithTimeout(async (signal) => {
      const { data, error } = await supabase
        .from('customer_tickets')
        .select('*')
        .eq('id', id)
        .abortSignal(signal)
        .single();
      if (error) throw error;
      return mapFromDb(data);
    }, `fetch ticket #${id}`, timeoutMs);
  },

  async getTicketByTicketId(ticketId: string, timeoutMs = TICKET_REQUEST_TIMEOUT_MS) {
    return runWithTimeout(async (signal) => {
      const { data, error } = await supabase
        .from('customer_tickets')
        .select('*')
        .eq('ticket_id', ticketId)
        .abortSignal(signal)
        .maybeSingle();
      if (error) throw error;
      return data ? mapFromDb(data) : null;
    }, `fetch ticket ${ticketId}`, timeoutMs);
  },

  async checkOrderIdExists(orderId: string, excludeTicketDbId?: number): Promise<{ exists: boolean; existingTicket: CustomerTicket | null }> {
    const trimmed = orderId ? orderId.trim() : '';
    if (!trimmed) return { exists: false, existingTicket: null };

    const normInput = trimmed.toLowerCase();

    // Query candidates matching order_id case-insensitively using ilike
    let query = supabase
      .from('customer_tickets')
      .select('*')
      .ilike('order_id', trimmed);

    if (excludeTicketDbId !== undefined && excludeTicketDbId !== null) {
      query = query.neq('id', excludeTicketDbId);
    }

    const { data, error } = await query;
    if (error) {
      console.error('Error checking order_id existence:', error);
      return { exists: false, existingTicket: null };
    }

    if (data && data.length > 0) {
      const match = data.find(t => String(t.order_id || '').trim().toLowerCase() === normInput);
      if (match) {
        return { exists: true, existingTicket: mapFromDb(match) };
      }
    }

    return { exists: false, existingTicket: null };
  },

  async getNextTicketId(): Promise<string> {
    const { data, error } = await supabase
      .from('customer_tickets')
      .select('ticket_id')
      .order('id', { ascending: false })
      .limit(50);

    if (error) {
      console.warn('Error fetching latest ticket_ids for sequence calculation:', error);
    }

    let maxNum = 0;
    if (data && data.length > 0) {
      data.forEach(row => {
        const match = String(row.ticket_id || '').match(/^CT-(\d+)$/i);
        if (match) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      });
    }

    return `CT-${String(maxNum + 1).padStart(4, '0')}`;
  },

  async createTicket(ticket: Omit<CustomerTicket, 'id' | 'ticketId' | 'createdAt' | 'updatedAt'>) {
    const normalizedOrderId = ticket.orderId ? ticket.orderId.trim() : '';
    
    // Check duplicate order ID prior to insertion
    if (normalizedOrderId) {
      const { exists } = await this.checkOrderIdExists(normalizedOrderId);
      if (exists) {
        throw new Error(`Order ID ${normalizedOrderId} already has a ticket.`);
      }
    }

    // Determine the next sequential ticket ID based on highest existing number
    const newTicketId = await this.getNextTicketId();
    const now = new Date().toISOString();

    let dbPayload = mapToDb({
      ...ticket,
      orderId: normalizedOrderId,
      ticketId: newTicketId,
      createdAt: now,
      updatedAt: now
    });

    const { data, error } = await supabase
      .from('customer_tickets')
      .insert([dbPayload])
      .select()
      .single();

    if (error) {
      const errStr = ((error.message || '') + ' ' + (error.details || '')).toLowerCase();
      // Only report Order ID duplicate if the error actually relates to order_id / idx_customer_tickets_unique_order_id
      if (errStr.includes('order_id') || errStr.includes('unique_order_id')) {
        throw new Error(`Order ID ${normalizedOrderId} already has a ticket.`);
      }
      if (errStr.includes('ticket_id')) {
        throw new Error(`Ticket sequence collision on ${newTicketId}. Please try again.`);
      }
      throw error;
    }

    // Non-blocking activity logging
    logActivity(
      'Customer Tickets',
      'Ticket Created',
      `Ticket ${newTicketId} was created for customer "${ticket.customerName || 'Unknown'}" (Issue: ${ticket.issueType || 'N/A'}${ticket.subIssue ? ` - ${ticket.subIssue}` : ''}).`
    );

    notifyTicketsChanged();
    return { id: data.id, ticketId: newTicketId };
  },

  async updateTicket(id: number, updates: Partial<Omit<CustomerTicket, 'id' | 'ticketId' | 'createdAt'>>) {
    if (updates.orderId !== undefined) {
      const normalizedOrderId = updates.orderId.trim();
      if (normalizedOrderId) {
        const { exists } = await this.checkOrderIdExists(normalizedOrderId, id);
        if (exists) {
          throw new Error(`Order ID ${normalizedOrderId} already has a ticket.`);
        }
      }
      updates.orderId = normalizedOrderId;
    }

    const now = new Date().toISOString();
    let dbPayload = mapToDb({
      ...updates,
      updatedAt: now
    });

    let { error } = await supabase
      .from('customer_tickets')
      .update(dbPayload)
      .eq('id', id);

    if (error) {
      const errStr = ((error.message || '') + ' ' + (error.details || '')).toLowerCase();
      if (errStr.includes('order_id') || errStr.includes('unique_order_id')) {
        throw new Error(`Order ID ${updates.orderId} already has a ticket.`);
      }
      throw error;
    }

    // Non-blocking activity logging
    const action = updates.status === 'Resolved' ? 'Ticket Resolved' : 'Ticket Updated';
    logActivity(
      'Customer Tickets',
      action,
      `Ticket ID ${id} was ${updates.status === 'Resolved' ? 'resolved' : 'updated'}${updates.customerName ? ` for "${updates.customerName}"` : ''}.`
    );

    notifyTicketsChanged();
  },

  async deleteTicket(id: number) {
    const { error } = await supabase
      .from('customer_tickets')
      .delete()
      .eq('id', id);
    if (error) throw error;
    notifyTicketsChanged();
  },

  async checkDuplicateTicket(orderId: string, awbNumber: string) {
    if (!orderId && !awbNumber) return null;

    let query = supabase
      .from('customer_tickets')
      .select('*');

    if (orderId && awbNumber) {
      query = query.or(`order_id.ilike."${orderId.trim()}",awb_number.ilike."${awbNumber.trim()}"`);
    } else if (orderId) {
      query = query.ilike('order_id', orderId.trim());
    } else {
      query = query.ilike('awb_number', awbNumber.trim());
    }

    const { data, error } = await query.limit(1).maybeSingle();
    if (error) throw error;
    return data ? mapFromDb(data) : null;
  },
  
  /**
   * Lightweight dashboard analytics query: fetches ONLY the 8 columns needed for KPIs & charts
   * (no descriptions, notes, payment proofs, QR URLs, or PII columns).
   */
  async getDashboardAnalytics(options?: {
    force?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<CustomerTicketDashboardAnalytics> {
    const force = options?.force ?? false;
    const timeoutMs = options?.timeoutMs ?? TICKET_REQUEST_TIMEOUT_MS;

    if (!force && !options?.signal && inFlightDashboardAnalytics) {
      return inFlightDashboardAnalytics;
    }

    const fetchPromise = runWithTimeout(async (signal) => {
      const allRows: TicketAnalyticsRow[] = [];
      let from = 0;

      while (true) {
        const to = from + TICKET_ANALYTICS_CHUNK_SIZE - 1;
        const { data, error } = await supabase
          .from('customer_tickets')
          .select(TICKET_ANALYTICS_COLUMNS)
          .order('created_at', { ascending: false })
          .range(from, to)
          .abortSignal(signal);

        if (error) throw error;

        const batch = data || [];
        for (const row of batch) {
          allRows.push(mapAnalyticsRowFromDb(row));
        }

        if (batch.length < TICKET_ANALYTICS_CHUNK_SIZE) {
          break;
        }
        from += TICKET_ANALYTICS_CHUNK_SIZE;
      }

      return computeDashboardAnalytics(allRows);
    }, 'fetch ticket dashboard analytics', timeoutMs, options?.signal).finally(() => {
      if (inFlightDashboardAnalytics === fetchPromise) {
        inFlightDashboardAnalytics = null;
      }
    });

    if (!options?.signal) {
      inFlightDashboardAnalytics = fetchPromise;
    }
    return fetchPromise;
  },

  // ==========================================
  // CUSTOM CATEGORY MANAGEMENT SERVICES
  // ==========================================
  async getCustomCategories(options?: { force?: boolean }): Promise<CustomCategoriesPayload> {
    const force = options?.force ?? false;
    if (!force && cachedCustomCategories && (Date.now() - cachedCustomCategories.fetchedAt) < METADATA_CACHE_TTL_MS) {
      return cachedCustomCategories.data;
    }
    if (!force && inFlightCustomCategories) {
      return inFlightCustomCategories;
    }

    const fetchPromise = runWithTimeout<CustomCategoriesPayload>(async (signal) => {
      const [{ data: issueTypes, error: itError }, { data: subIssues, error: siError }] = await Promise.all([
        supabase
          .from('ticket_issue_types')
          .select('*')
          .eq('active', true)
          .order('name', { ascending: true })
          .abortSignal(signal),
        supabase
          .from('ticket_sub_issues')
          .select(`
            *,
            ticket_issue_types ( id, name )
          `)
          .eq('active', true)
          .order('name', { ascending: true })
          .abortSignal(signal),
      ]);

      if (itError) throw itError;
      if (siError) throw siError;

      const customSubIssues = (subIssues || []).map((item: any) => ({
        id: item.id,
        issue_type_id: item.issue_type_id,
        name: item.name,
        description: item.description,
        active: item.active,
        created_at: item.created_at,
        issueTypeName: item.ticket_issue_types?.name
      }));

      const payload: CustomCategoriesPayload = {
        customIssueTypes: issueTypes || [],
        customSubIssues
      };
      cachedCustomCategories = { data: payload, fetchedAt: Date.now() };
      return payload;
    }, 'fetch custom ticket categories', 10000)
      .catch((err: any) => {
        console.warn('[CustomerTickets] Custom ticket categories query failed or timed out:', err?.message || err);
        return {
          customIssueTypes: [],
          customSubIssues: []
        };
      })
      .finally(() => {
        if (inFlightCustomCategories === fetchPromise) {
          inFlightCustomCategories = null;
        }
      });

    inFlightCustomCategories = fetchPromise;
    return fetchPromise;
  },

  async ensureIssueTypeRecord(issueTypeName: string) {
    const trimmedName = issueTypeName.trim();
    if (!trimmedName) throw new Error('Issue Type name cannot be empty');

    // 1. Try case-insensitive lookup
    const { data: existing, error: fetchErr } = await supabase
      .from('ticket_issue_types')
      .select('id, name')
      .ilike('name', trimmedName)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (existing) {
      return existing;
    }

    // 2. Insert new parent row
    const { data: inserted, error: insertErr } = await supabase
      .from('ticket_issue_types')
      .insert([{ name: trimmedName }])
      .select()
      .single();

    if (insertErr) {
      // Race-condition fallback: if duplicate error occurred, fetch again
      if (insertErr.code === '23505' || insertErr.message.includes('duplicate') || insertErr.message.includes('unique')) {
        const { data: retryData, error: retryErr } = await supabase
          .from('ticket_issue_types')
          .select('id, name')
          .ilike('name', trimmedName)
          .single();
        if (retryErr) throw retryErr;
        return retryData;
      }
      throw insertErr;
    }

    return inserted;
  },

  async addCustomIssueType(name: string, description?: string) {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new Error('Issue Type name is required');
    }

    // Case-insensitive check
    const { data: existing } = await supabase
      .from('ticket_issue_types')
      .select('id, name')
      .ilike('name', trimmedName)
      .maybeSingle();

    if (existing) {
      throw new Error(`Issue Type "${trimmedName}" already exists`);
    }

    const { data, error } = await supabase
      .from('ticket_issue_types')
      .insert([{
        name: trimmedName,
        description: description?.trim() || null
      }])
      .select()
      .single();

    if (error) {
      if (error.code === '23505' || error.message.includes('unique')) {
        throw new Error(`Issue Type "${trimmedName}" already exists`);
      }
      throw error;
    }

    cachedCustomCategories = null;
    return data;
  },

  async addCustomSubIssue(issueTypeId: number, name: string, description?: string) {
    const trimmedName = name.trim();
    if (!issueTypeId) {
      throw new Error('Valid Issue Type ID is required');
    }
    if (!trimmedName) {
      throw new Error('Sub-Issue name is required');
    }

    // Scoped case-insensitive duplicate check
    const { data: existing } = await supabase
      .from('ticket_sub_issues')
      .select('id, name')
      .eq('issue_type_id', issueTypeId)
      .ilike('name', trimmedName)
      .maybeSingle();

    if (existing) {
      throw new Error(`Sub-Issue "${trimmedName}" already exists under this Issue Type`);
    }

    const { data, error } = await supabase
      .from('ticket_sub_issues')
      .insert([{
        issue_type_id: issueTypeId,
        name: trimmedName,
        description: description?.trim() || null
      }])
      .select()
      .single();

    if (error) {
      if (error.code === '23505' || error.message.includes('unique')) {
        throw new Error(`Sub-Issue "${trimmedName}" already exists under this Issue Type`);
      }
      throw error;
    }

    cachedCustomCategories = null;
    return data;
  },

  async uploadTicketQrImage(file: File) {
    if (!file) throw new Error('No file selected');

    // 1. File Type Validation
    const validTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const validExts = ['jpg', 'jpeg', 'png', 'webp'];

    if (!validTypes.includes(file.type.toLowerCase()) && !validExts.includes(ext)) {
      throw new Error('Invalid file format. Only JPG, JPEG, PNG, and WEBP images are allowed.');
    }

    // 2. File Size Validation (Max 5MB)
    const MAX_SIZE = 5 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      throw new Error('File size exceeds 5MB limit. Please upload a smaller image.');
    }

    // 3. Generate Safe Unique Filename
    const sanitizedName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
    const fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 9)}_${sanitizedName}`;

    // 4. Upload to ticket-qr-codes bucket (with fallback to influencer-profiles)
    let bucketName = 'ticket-qr-codes';
    let { error: uploadErr } = await supabase.storage
      .from(bucketName)
      .upload(fileName, file, { cacheControl: '3600', upsert: false });

    if (uploadErr && (uploadErr.message?.includes('bucket') || uploadErr.message?.includes('not found'))) {
      bucketName = 'influencer-profiles';
      const res = await supabase.storage
        .from(bucketName)
        .upload(fileName, file, { cacheControl: '3600', upsert: false });
      uploadErr = res.error;
    }

    if (uploadErr) throw new Error(`Image upload failed: ${uploadErr.message}`);

    const { data: publicData } = supabase.storage
      .from(bucketName)
      .getPublicUrl(fileName);

    return {
      publicUrl: publicData.publicUrl,
      filePath: fileName,
      bucket: bucketName
    };
  },

  async uploadTicketPaymentProof(file: File) {
    if (!file) throw new Error('No file selected');

    // 1. File Type Validation: Strictly PDF only
    const isPdfMime = file.type === 'application/pdf';
    const isPdfExt = file.name.toLowerCase().endsWith('.pdf');
    if (!isPdfMime && !isPdfExt) {
      throw new Error('Invalid file format. Only PDF files (.pdf) are allowed as payment proof.');
    }

    // 2. File Size Validation (Max 15MB)
    const MAX_SIZE = 15 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      throw new Error('File size exceeds 15MB limit. Please upload a smaller PDF file.');
    }

    // 3. Generate Safe Unique Filename
    const sanitizedName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
    const fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 9)}_${sanitizedName}`;

    // 4. Upload to ticket-payment-proofs bucket
    const bucketName = 'ticket-payment-proofs';
    const { error: uploadErr } = await supabase.storage
      .from(bucketName)
      .upload(fileName, file, { cacheControl: '3600', upsert: false, contentType: 'application/pdf' });

    if (uploadErr) {
      throw new Error(`Payment proof upload failed: ${uploadErr.message}`);
    }

    const { data: publicData } = supabase.storage
      .from(bucketName)
      .getPublicUrl(fileName);

    return {
      publicUrl: publicData.publicUrl,
      filePath: fileName,
      fileName: file.name
    };
  },

  // ==========================================
  // CUSTOM COURIER PARTNER MANAGEMENT SERVICES
  // ==========================================
  async getCustomCourierPartners(options?: { force?: boolean }): Promise<CustomCourierPartnerRecord[]> {
    const force = options?.force ?? false;
    if (!force && cachedCustomCouriers && (Date.now() - cachedCustomCouriers.fetchedAt) < METADATA_CACHE_TTL_MS) {
      return cachedCustomCouriers.data;
    }
    if (!force && inFlightCustomCouriers) {
      return inFlightCustomCouriers;
    }

    const fetchPromise = runWithTimeout<CustomCourierPartnerRecord[]>(async (signal) => {
      const { data, error } = await supabase
        .from('ticket_courier_partners')
        .select('*')
        .eq('active', true)
        .order('name', { ascending: true })
        .abortSignal(signal);

      if (error) throw error;

      const list = (data || []).map((d: any) => ({
        id: d.id,
        name: d.name,
        description: d.description,
        active: d.active,
        created_at: d.created_at
      }));
      cachedCustomCouriers = { data: list, fetchedAt: Date.now() };
      return list;
    }, 'fetch custom courier partners', 10000)
      .catch((err: any) => {
        console.warn('[CustomerTickets] Could not fetch ticket_courier_partners:', err?.message || err);
        return [];
      })
      .finally(() => {
        if (inFlightCustomCouriers === fetchPromise) {
          inFlightCustomCouriers = null;
        }
      });

    inFlightCustomCouriers = fetchPromise;
    return fetchPromise;
  },

  async addCustomCourierPartner(name: string, description?: string): Promise<CustomCourierPartnerRecord> {
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error('Courier Partner name is required');

    const { data, error } = await supabase
      .from('ticket_courier_partners')
      .insert([{
        name: trimmedName,
        description: description?.trim() || null
      }])
      .select()
      .single();

    if (error) {
      const errStr = (error.message || '') + (error.details || '') + (error.code || '');
      if (error.code === '23505' || errStr.toLowerCase().includes('unique') || errStr.toLowerCase().includes('duplicate')) {
        throw new Error(`Courier Partner "${trimmedName}" already exists.`);
      }
      throw error;
    }

    cachedCustomCouriers = null;
    return {
      id: data.id,
      name: data.name,
      description: data.description,
      active: data.active,
      created_at: data.created_at
    };
  }
};

export const downloadFileBlob = async (url: string, defaultFilename: string) => {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const blob = await response.blob();
    const blobUrl = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = defaultFilename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(blobUrl);
  } catch (err) {
    console.warn('Direct blob download failed, falling back to direct anchor:', err);
    const link = document.createElement('a');
    link.href = url;
    link.download = defaultFilename;
    link.target = '_blank';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
};
