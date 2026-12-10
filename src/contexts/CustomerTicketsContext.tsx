import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';
import type { CustomerTicket } from '../types/customer-tickets';
import type { DateRange } from '../components/ui/DateRangePickerModal';
import {
  customerTicketsService,
  DEFAULT_TICKETS_PAGE_SIZE,
  EMPTY_DASHBOARD_ANALYTICS,
  formatTicketError,
  type CustomerTicketDashboardAnalytics,
  type TicketCategoryCounts,
  type TicketErrorState,
  type TicketListQueryParams,
} from '../services/customerTicketsService';

export type TicketListCategory = 'open' | 'resend' | 'resolved';

export interface TicketListFilters {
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

export interface TicketCountsSliceState {
  counts: TicketCategoryCounts;
  loading: boolean;
  hasLoadedOnce: boolean;
  error: TicketErrorState | null;
}

export interface TicketDashboardSliceState {
  analytics: CustomerTicketDashboardAnalytics;
  loading: boolean;
  isRefreshing: boolean;
  hasLoadedOnce: boolean;
  error: TicketErrorState | null;
  lastUpdatedAt: Date | null;
}

export interface TicketListSliceState {
  tickets: CustomerTicket[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  loading: boolean;
  isRefreshing: boolean;
  hasLoadedOnce: boolean;
  error: TicketErrorState | null;
  lastQueryKey: string | null;
  lastParams: TicketListFilters;
  lastUpdatedAt: Date | null;
}

export interface CustomerTicketsContextValue {
  countsSlice: TicketCountsSliceState;
  dashboardSlice: TicketDashboardSliceState;
  listSlices: Record<TicketListCategory, TicketListSliceState>;
  loadCounts: (options?: { force?: boolean; silent?: boolean }) => Promise<void>;
  loadDashboard: (options?: { force?: boolean; silent?: boolean }) => Promise<void>;
  loadTicketList: (
    category: TicketListCategory,
    filters?: TicketListFilters,
    options?: { force?: boolean; silent?: boolean }
  ) => Promise<void>;
  findCachedTicketById: (id: number) => CustomerTicket | undefined;
  invalidateAndRefreshLoadedSections: (options?: { silent?: boolean }) => Promise<void>;
}

const createInitialCountsSlice = (): TicketCountsSliceState => ({
  counts: { total: 0, open: 0, resend: 0, resolved: 0 },
  loading: false,
  hasLoadedOnce: false,
  error: null,
});

const createInitialDashboardSlice = (): TicketDashboardSliceState => ({
  analytics: EMPTY_DASHBOARD_ANALYTICS,
  loading: false,
  isRefreshing: false,
  hasLoadedOnce: false,
  error: null,
  lastUpdatedAt: null,
});

const createInitialListSlice = (): TicketListSliceState => ({
  tickets: [],
  totalCount: 0,
  page: 1,
  pageSize: DEFAULT_TICKETS_PAGE_SIZE,
  totalPages: 1,
  loading: false,
  isRefreshing: false,
  hasLoadedOnce: false,
  error: null,
  lastQueryKey: null,
  lastParams: { page: 1, pageSize: DEFAULT_TICKETS_PAGE_SIZE },
  lastUpdatedAt: null,
});

const buildQueryKey = (category: TicketListCategory, filters: TicketListFilters): string =>
  JSON.stringify({
    category,
    page: filters.page ?? 1,
    pageSize: filters.pageSize ?? DEFAULT_TICKETS_PAGE_SIZE,
    search: (filters.search || '').trim(),
    status: filters.status || '',
    issueType: filters.issueType || '',
    priority: filters.priority || '',
    courierPartner: filters.courierPartner || '',
    resolutionFilter: filters.resolutionFilter || '',
    startDate: filters.dateRange?.startDate ? filters.dateRange.startDate.toISOString() : null,
    endDate: filters.dateRange?.endDate ? filters.dateRange.endDate.toISOString() : null,
  });

const hasActiveFilters = (filters: TicketListFilters): boolean =>
  Boolean(
    (filters.search && filters.search.trim()) ||
      filters.status ||
      filters.issueType ||
      filters.priority ||
      filters.courierPartner ||
      filters.resolutionFilter ||
      filters.dateRange?.startDate
  );

const isCancelledError = (err: unknown): boolean => {
  const anyErr = err as any;
  return anyErr?.name === 'AbortError' && !anyErr?.isTimeout;
};

const CustomerTicketsContext = createContext<CustomerTicketsContextValue | undefined>(undefined);

export const CustomerTicketsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [countsSlice, setCountsSlice] = useState<TicketCountsSliceState>(createInitialCountsSlice);
  const [dashboardSlice, setDashboardSlice] = useState<TicketDashboardSliceState>(createInitialDashboardSlice);
  const [listSlices, setListSlices] = useState<Record<TicketListCategory, TicketListSliceState>>({
    open: createInitialListSlice(),
    resend: createInitialListSlice(),
    resolved: createInitialListSlice(),
  });

  const isMountedRef = useRef(true);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Refs for synchronous cache / stale-request guards without triggering effect loops
  const countsStateRef = useRef(countsSlice);
  countsStateRef.current = countsSlice;

  const dashboardStateRef = useRef(dashboardSlice);
  dashboardStateRef.current = dashboardSlice;

  const listSlicesRef = useRef(listSlices);
  listSlicesRef.current = listSlices;

  // Independent request IDs, AbortControllers, and in-flight refs per section
  // (Tracked via refs + cleared on unmount so React 18 StrictMode double-mount never wedges)
  const countsReqIdRef = useRef(0);
  const countsAbortRef = useRef<AbortController | null>(null);
  const countsInFlightRef = useRef(false);

  const dashboardReqIdRef = useRef(0);
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const dashboardInFlightRef = useRef(false);

  const listReqIdsRef = useRef<Record<TicketListCategory, number>>({ open: 0, resend: 0, resolved: 0 });
  const listAbortsRef = useRef<Record<TicketListCategory, AbortController | null>>({
    open: null,
    resend: null,
    resolved: null,
  });
  const listInFlightKeysRef = useRef<Record<TicketListCategory, string | null>>({
    open: null,
    resend: null,
    resolved: null,
  });

  const loadCounts = useCallback(async (options?: { force?: boolean; silent?: boolean }) => {
    const force = options?.force ?? false;
    const current = countsStateRef.current;

    if (!force && (current.hasLoadedOnce || countsInFlightRef.current)) {
      return;
    }

    countsAbortRef.current?.abort();
    const controller = new AbortController();
    countsAbortRef.current = controller;
    countsInFlightRef.current = true;
    const reqId = ++countsReqIdRef.current;

    if (isMountedRef.current) {
      setCountsSlice(prev => ({
        ...prev,
        loading: prev.hasLoadedOnce ? prev.loading : true,
        error: force ? null : prev.error,
      }));
    }

    try {
      const counts = await customerTicketsService.getTicketCounts({
        force,
        signal: controller.signal,
      });

      if (!isMountedRef.current || reqId !== countsReqIdRef.current) return;

      countsInFlightRef.current = false;
      setCountsSlice({
        counts,
        loading: false,
        hasLoadedOnce: true,
        error: null,
      });
    } catch (err) {
      if (reqId === countsReqIdRef.current) {
        countsInFlightRef.current = false;
      }
      if (!isMountedRef.current || reqId !== countsReqIdRef.current || isCancelledError(err)) {
        return;
      }

      const formatted = formatTicketError(err, 'load ticket counts');
      console.error('[CustomerTicketsContext] Counts fetch failed:', {
        reqId,
        code: formatted.code,
        isTimeout: formatted.isTimeout,
        technicalDetails: formatted.technicalDetails,
      });
      setCountsSlice(prev => ({
        ...prev,
        loading: false,
        error: formatted,
      }));
    }
  }, []);

  const loadDashboard = useCallback(async (options?: { force?: boolean; silent?: boolean }) => {
    const force = options?.force ?? false;
    const silent = options?.silent ?? false;
    const current = dashboardStateRef.current;

    // Skip redundant requests when switching back to Dashboard if already loaded
    if (!force && (current.hasLoadedOnce || dashboardInFlightRef.current)) {
      return;
    }

    dashboardAbortRef.current?.abort();
    const controller = new AbortController();
    dashboardAbortRef.current = controller;
    dashboardInFlightRef.current = true;
    const reqId = ++dashboardReqIdRef.current;

    if (isMountedRef.current) {
      setDashboardSlice(prev => ({
        ...prev,
        loading: !prev.hasLoadedOnce,
        isRefreshing: prev.hasLoadedOnce && !silent,
        error: force ? null : prev.error,
      }));
    }

    try {
      const analytics = await customerTicketsService.getDashboardAnalytics({
        force,
        signal: controller.signal,
      });

      if (!isMountedRef.current || reqId !== dashboardReqIdRef.current) return;

      dashboardInFlightRef.current = false;
      setDashboardSlice({
        analytics,
        loading: false,
        isRefreshing: false,
        hasLoadedOnce: true,
        error: null,
        lastUpdatedAt: new Date(),
      });

      // Hydrate navigation badge counts from the single lightweight analytics query (zero extra count queries!)
      countsInFlightRef.current = false;
      setCountsSlice({
        counts: {
          total: analytics.totalTickets,
          open: analytics.openTickets,
          resend: analytics.resendTickets,
          resolved: analytics.resolvedTickets,
        },
        loading: false,
        hasLoadedOnce: true,
        error: null,
      });
    } catch (err) {
      if (reqId === dashboardReqIdRef.current) {
        dashboardInFlightRef.current = false;
      }
      if (!isMountedRef.current || reqId !== dashboardReqIdRef.current || isCancelledError(err)) {
        return;
      }

      const formatted = formatTicketError(err, 'load ticket dashboard analytics');
      console.error('[CustomerTicketsContext] Dashboard analytics fetch failed:', {
        reqId,
        code: formatted.code,
        isTimeout: formatted.isTimeout,
        technicalDetails: formatted.technicalDetails,
      });
      setDashboardSlice(prev => ({
        ...prev,
        loading: false,
        isRefreshing: false,
        error: formatted,
      }));
    }
  }, []);

  const loadTicketList = useCallback(
    async (
      category: TicketListCategory,
      filters: TicketListFilters = {},
      options?: { force?: boolean; silent?: boolean }
    ) => {
      const force = options?.force ?? false;
      const silent = options?.silent ?? false;
      const normalizedFilters: TicketListFilters = {
        page: filters.page ?? 1,
        pageSize: filters.pageSize ?? DEFAULT_TICKETS_PAGE_SIZE,
        search: filters.search ?? '',
        status: filters.status ?? '',
        issueType: filters.issueType ?? '',
        priority: filters.priority ?? '',
        courierPartner: filters.courierPartner ?? '',
        resolutionFilter: filters.resolutionFilter ?? '',
        dateRange: filters.dateRange ?? null,
      };

      const queryKey = buildQueryKey(category, normalizedFilters);
      const current = listSlicesRef.current[category];

      // Avoid duplicate requests when switching tabs with unchanged query parameters
      if (!force) {
        if (current.hasLoadedOnce && current.lastQueryKey === queryKey && !current.error) {
          return;
        }
        if (listInFlightKeysRef.current[category] === queryKey) {
          return;
        }
      }

      // Cancel any previous in-flight request for this specific tab only
      listAbortsRef.current[category]?.abort();
      const controller = new AbortController();
      listAbortsRef.current[category] = controller;
      listInFlightKeysRef.current[category] = queryKey;
      const reqId = ++listReqIdsRef.current[category];

      if (isMountedRef.current) {
        setListSlices(prev => {
          const prevSlice = prev[category];
          return {
            ...prev,
            [category]: {
              ...prevSlice,
              loading: !prevSlice.hasLoadedOnce,
              isRefreshing: prevSlice.hasLoadedOnce && !silent,
              error: force ? null : prevSlice.error,
              lastParams: normalizedFilters,
            },
          };
        });
      }

      try {
        const queryParams: TicketListQueryParams = {
          category,
          ...normalizedFilters,
        };
        const result = await customerTicketsService.getTicketsPage(queryParams, {
          signal: controller.signal,
        });

        if (!isMountedRef.current || reqId !== listReqIdsRef.current[category]) {
          return;
        }

        listInFlightKeysRef.current[category] = null;

        setListSlices(prev => ({
          ...prev,
          [category]: {
            tickets: result.tickets,
            totalCount: result.totalCount,
            page: result.page,
            pageSize: result.pageSize,
            totalPages: result.totalPages,
            loading: false,
            isRefreshing: false,
            hasLoadedOnce: true,
            error: null,
            lastQueryKey: queryKey,
            lastParams: normalizedFilters,
            lastUpdatedAt: new Date(),
          },
        }));

        // When unfiltered, this exact server count keeps the corresponding tab badge fresh immediately
        if (!hasActiveFilters(normalizedFilters)) {
          setCountsSlice(prev => {
            const nextCounts = { ...prev.counts, [category]: result.totalCount };
            nextCounts.total = nextCounts.open + nextCounts.resend + nextCounts.resolved;
            return {
              ...prev,
              counts: nextCounts,
            };
          });
        }
      } catch (err) {
        if (reqId === listReqIdsRef.current[category]) {
          listInFlightKeysRef.current[category] = null;
        }
        if (!isMountedRef.current || reqId !== listReqIdsRef.current[category]) {
          return;
        }

        if (isCancelledError(err)) {
          return;
        }

        const formatted = formatTicketError(err, `load ${category} tickets`);
        console.error(`[CustomerTicketsContext] ${category} tickets fetch failed:`, {
          reqId,
          code: formatted.code,
          isTimeout: formatted.isTimeout,
          technicalDetails: formatted.technicalDetails,
        });

        setListSlices(prev => ({
          ...prev,
          [category]: {
            ...prev[category],
            loading: false,
            isRefreshing: false,
            error: formatted,
          },
        }));
      }
    },
    []
  );

  const findCachedTicketById = useCallback((id: number): CustomerTicket | undefined => {
    const slices = listSlicesRef.current;
    for (const cat of ['open', 'resend', 'resolved'] as TicketListCategory[]) {
      const match = slices[cat].tickets.find(t => Number(t.id) === id);
      if (match) return match;
    }
    return undefined;
  }, []);

  const invalidateAndRefreshLoadedSections = useCallback(
    async (options?: { silent?: boolean }) => {
      const silent = options?.silent ?? true;
      const tasks: Promise<void>[] = [];

      // Mark unloaded list slices' cache keys stale and refresh only sections already visited
      const dashLoaded = dashboardStateRef.current.hasLoadedOnce;
      if (dashLoaded) {
        tasks.push(loadDashboard({ force: true, silent }));
      } else {
        tasks.push(loadCounts({ force: true, silent }));
      }

      const slices = listSlicesRef.current;
      (['open', 'resend', 'resolved'] as TicketListCategory[]).forEach(cat => {
        if (slices[cat].hasLoadedOnce) {
          tasks.push(loadTicketList(cat, slices[cat].lastParams, { force: true, silent }));
        }
      });

      await Promise.allSettled(tasks);
    },
    [loadCounts, loadDashboard, loadTicketList]
  );

  const scheduleRefresh = useCallback(
    (delayMs: number) => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) {
          invalidateAndRefreshLoadedSections({ silent: true });
        }
      }, delayMs);
    },
    [invalidateAndRefreshLoadedSections]
  );

  useEffect(() => {
    isMountedRef.current = true;

    const handleTicketsUpdated = () => {
      scheduleRefresh(200);
    };
    window.addEventListener('customer_tickets_updated', handleTicketsUpdated);

    const channelName = `customer-tickets-shared-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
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
          scheduleRefresh(450);
        }
      )
      .subscribe();

    return () => {
      isMountedRef.current = false;
      countsAbortRef.current?.abort();
      dashboardAbortRef.current?.abort();
      listAbortsRef.current.open?.abort();
      listAbortsRef.current.resend?.abort();
      listAbortsRef.current.resolved?.abort();
      countsInFlightRef.current = false;
      dashboardInFlightRef.current = false;
      listInFlightKeysRef.current = { open: null, resend: null, resolved: null };
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      window.removeEventListener('customer_tickets_updated', handleTicketsUpdated);
      supabase.removeChannel(channel);
    };
  }, [scheduleRefresh]);

  const value = useMemo<CustomerTicketsContextValue>(
    () => ({
      countsSlice,
      dashboardSlice,
      listSlices,
      loadCounts,
      loadDashboard,
      loadTicketList,
      findCachedTicketById,
      invalidateAndRefreshLoadedSections,
    }),
    [
      countsSlice,
      dashboardSlice,
      listSlices,
      loadCounts,
      loadDashboard,
      loadTicketList,
      findCachedTicketById,
      invalidateAndRefreshLoadedSections,
    ]
  );

  return (
    <CustomerTicketsContext.Provider value={value}>
      {children}
    </CustomerTicketsContext.Provider>
  );
};

export const useCustomerTickets = (): CustomerTicketsContextValue => {
  const ctx = useContext(CustomerTicketsContext);
  if (!ctx) {
    throw new Error('useCustomerTickets must be used within a CustomerTicketsProvider');
  }
  return ctx;
};
