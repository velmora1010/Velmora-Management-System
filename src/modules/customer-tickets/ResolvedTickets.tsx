import { useCallback } from 'react';
import { TicketList } from './TicketList';
import { useCustomerTickets, type TicketListFilters } from '../../contexts/CustomerTicketsContext';

export const ResolvedTickets = () => {
  const { listSlices, loadTicketList, invalidateAndRefreshLoadedSections } = useCustomerTickets();
  const slice = listSlices.resolved;

  const handleQueryChange = useCallback(
    (filters: TicketListFilters) => {
      loadTicketList('resolved', filters);
    },
    [loadTicketList]
  );

  const handleRetry = useCallback(() => {
    loadTicketList('resolved', slice.lastParams, { force: true });
  }, [loadTicketList, slice.lastParams]);

  const handleTicketUpdated = useCallback(() => {
    invalidateAndRefreshLoadedSections({ silent: false });
  }, [invalidateAndRefreshLoadedSections]);

  return (
    <TicketList
      tickets={slice.tickets}
      title="Resolved Tickets"
      subtitle="History of closed customer issues."
      emptyMessage="No resolved tickets found."
      showResolutionFilter={true}
      loading={(slice.loading || (!slice.hasLoadedOnce && !slice.error)) && !slice.hasLoadedOnce}
      isRefreshing={slice.isRefreshing}
      error={slice.error}
      hasLoadedOnce={slice.hasLoadedOnce}
      serverSide={true}
      totalCount={slice.totalCount}
      serverPage={slice.page}
      serverTotalPages={slice.totalPages}
      initialFilters={slice.lastParams}
      onQueryChange={handleQueryChange}
      onRetry={handleRetry}
      onTicketUpdated={handleTicketUpdated}
    />
  );
};
