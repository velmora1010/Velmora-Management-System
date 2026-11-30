import { useEffect, useState } from 'react';
import { TicketList } from './TicketList';
import { customerTicketsService } from '../../services/customerTicketsService';
import type { CustomerTicket } from '../../types/customer-tickets';

export const OpenTickets = () => {
  const [tickets, setTickets] = useState<CustomerTicket[]>([]);

  useEffect(() => {
    loadTickets();
    const handleUpdate = () => {
      loadTickets();
    };
    window.addEventListener('customer_tickets_updated', handleUpdate);
    return () => window.removeEventListener('customer_tickets_updated', handleUpdate);
  }, []);

  const loadTickets = async () => {
    const data = await customerTicketsService.getOpenTickets();
    setTickets(data);
  };

  return (
    <TicketList 
      tickets={tickets}
      title="Open Tickets"
      subtitle="Manage and track active customer issues."
      emptyMessage="No open tickets found. Great job!"
      onTicketUpdated={loadTickets}
    />
  );
};
