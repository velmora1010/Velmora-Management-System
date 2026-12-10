import { useCallback } from 'react';
import { TicketList } from './TicketList';
import { useCustomerTickets, type TicketListFilters } from '../../contexts/CustomerTicketsContext';

export const OpenTickets = () => {
  const { listSlices, loadTicketList, invalidateAndRefreshLoadedSections } = useCustomerTickets();
  const slice = listSlices.open;

  const handleQueryChange = useCallback(
    (filters: TicketListFilters) => {
      loadTicketList('open', filters);
    },
    [loadTicketList]
  );

  const handleRetry = useCallback(() => {
    loadTicketList('open', slice.lastParams, { force: true });
  }, [loadTicketList, slice.lastParams]);

  const handleTicketUpdated = useCallback(() => {
    invalidateAndRefreshLoadedSections({ silent: false });
  }, [invalidateAndRefreshLoadedSections]);

  return (
    <TicketList
      tickets={slice.tickets}
      title="Open Tickets"
      subtitle="Manage and track active customer issues."
      emptyMessage="No open tickets found. Great job!"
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
