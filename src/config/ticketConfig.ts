import type { IssueType, DefaultIssueType } from '../types/customer-tickets';

export const DEFAULT_COURIER_PARTNERS = [
  'ST Courier',
  'Delhivery',
  'Ekart',
  'Amazon',
  'IThink Delhivery',
  'IThink Ekart',
  'Ithink Amazon'
];

export const DEFAULT_ISSUE_TYPES: DefaultIssueType[] = [
  'Transport Issue',
  'Delivery Delay',
  'Delivery Attempt Failed',
  'Customer Not Available',
  'Customer Not Responding',
  'Wrong / Incomplete Address',
  'Delivery Rescheduled',
  'RTO Issue',
  'Shipment Lost',
  'Shipment Damaged in Transit',
  'Damaged Product',
  'Missing Product',
  'Wrong Product',
  'Wrong Quantity',
  'Leaked / Spilled Product',
  'Expired / Near Expiry Product',
  'Replacement',
  'Refund',
  'Order Cancellation',
  'Payment Issue'
];

export const DEFAULT_SUB_OPTIONS_MAP: Record<DefaultIssueType, string[]> = {
  'Transport Issue': [
    'Courier Delay',
    'Shipment Not Moving',
    'Courier Contact Issue',
    'Shipment Tracking Issue'
  ],
  'Delivery Delay': [
    'Courier Delay',
    'Address Issue',
    'Customer Unavailable',
    'Customer Not Responding'
  ],
  'Delivery Attempt Failed': [
    'Customer Not Available',
    'Address Issue',
    'Customer Not Responding',
    'Delivery Attempt Without Contact'
  ],
  'Customer Not Available': [
    'Reattempt Delivery',
    'Contact Customer',
    'RTO'
  ],
  'Customer Not Responding': [
    'Wait for Customer',
    'Contact Customer Again',
    'Cancel Order',
    'RTO'
  ],
  'Wrong / Incomplete Address': [
    'Wrong Address',
    'Missing Address Details',
    'Pincode Issue',
    'Address Not Serviceable'
  ],
  'Delivery Rescheduled': [
    'Customer Requested',
    'Courier Rescheduled',
    'Address Issue'
  ],
  'RTO Issue': [
    'Refund Amount',
    'Resend Product'
  ],
  'Shipment Lost': [
    'Resend Product',
    'Resend Shipment',
    'Courier Claim',
    'Refund Customer'
  ],
  'Shipment Damaged in Transit': [
    'Resend Product',
    'Resend Shipment',
    'Courier Claim',
    'Refund Customer'
  ],
  'Damaged Product': [
    'Resend Product',
    'Refund Amount'
  ],
  'Missing Product': [
    'Resend Product',
    'Resend Missing Product',
    'Refund Amount'
  ],
  'Wrong Product': [
    'Resend Product',
    'Replacement / Resend Product',
    'Refund Amount'
  ],
  'Wrong Quantity': [
    'Resend Product',
    'Resend Missing Quantity',
    'Refund Amount'
  ],
  'Leaked / Spilled Product': [
    'Resend Product',
    'Partial Refund',
    'Full Refund'
  ],
  'Leakage Issue': [
    'Resend Product',
    'Partial Refund',
    'Full Refund'
  ],
  'Delivery Issue': [
    'Resend Product',
    'Refund Amount',
    'Reattempt Delivery'
  ],
  'Expired / Near Expiry Product': [
    'Resend Product',
    'Full Refund'
  ],
  'Replacement': [
    'Resend Product',
    'Resend Same Product',
    'Resend Different Product',
    'Refund Instead'
  ],
  'Refund': [
    'Full Refund',
    'Partial Refund',
    'Refund Shipping Amount'
  ],
  'Order Cancellation': [
    'Cancel Before Dispatch',
    'Cancel After Dispatch',
    'RTO'
  ],
  'Payment Issue': [
    'Payment Failed',
    'Payment Pending',
    'COD Issue',
    'Refund Required'
  ]
};

// Legacy backward-compatibility alias
export const ALL_ISSUE_TYPES: string[] = DEFAULT_ISSUE_TYPES;

export const getSubOptionsForIssueType = (
  issueType: IssueType | string,
  customSubIssuesMap?: Record<string, string[]>
): string[] => {
  if (!issueType) return [];
  
  // Find case-insensitive match in default map
  const defaultKey = Object.keys(DEFAULT_SUB_OPTIONS_MAP).find(
    k => k.toLowerCase() === issueType.trim().toLowerCase()
  ) as DefaultIssueType | undefined;

  const defaultSubOptions = defaultKey ? DEFAULT_SUB_OPTIONS_MAP[defaultKey] : [];

  // Find case-insensitive match in custom map
  let customSubOptions: string[] = [];
  if (customSubIssuesMap) {
    const customKey = Object.keys(customSubIssuesMap).find(
      k => k.toLowerCase() === issueType.trim().toLowerCase()
    );
    if (customKey) {
      customSubOptions = customSubIssuesMap[customKey] || [];
    }
  }

  // Combine and deduplicate case-insensitively
  const combined: string[] = [...defaultSubOptions];
  for (const customOpt of customSubOptions) {
    if (!combined.some(existing => existing.toLowerCase() === customOpt.toLowerCase())) {
      combined.push(customOpt);
    }
  }

  // If no options exist for this issue type, supply standard resolutions including Resend Product
  if (combined.length === 0) {
    return ['Resend Product', 'Refund Amount', 'Replacement', 'Resolved'];
  }

  return combined;
};

export const hasSubOptions = (
  issueType: IssueType | string,
  customSubIssuesMap?: Record<string, string[]>
): boolean => {
  const options = getSubOptionsForIssueType(issueType, customSubIssuesMap);
  return options.length > 0;
};

export const getSubIssueLabel = (issueType: IssueType | string): string => {
  if (!issueType) return 'Resolution Required *';
  return 'Resolution Required *';
};

/**
 * Determines whether a ticket qualifies for the Resend Products section.
 * Criteria: Resolution Required (subIssue / sub_issue) is set to "Resend Product".
 * This applies to ALL issue types (RTO Issue, Damaged Product, Missing Product, Wrong Product, Leakage Issue, Delivery Issue, etc.).
 */
export const isResendProductTicket = (ticket: {
  issueType?: string | null;
  subIssue?: string | null;
  sub_issue?: string | null;
}): boolean => {
  const sub = (ticket.subIssue || ticket.sub_issue || '').trim().toLowerCase();
  if (!sub) return false;

  // Primary criteria: Resolution Required is "Resend Product" or contains/starts with "resend"
  // Handles:
  // - "Resend Product"
  // - "Resend"
  // - "Resend Missing Product"
  // - "Replacement / Resend Product"
  // - "Resend Same Product"
  // - "Resend Different Product"
  // - "Resend Shipment"
  // Strictly excludes refunds, cancellations, customer wait, etc.
  return (
    sub === 'resend product' ||
    sub === 'resend' ||
    sub.startsWith('resend product') ||
    sub.includes('resend product') ||
    sub.startsWith('resend')
  );
};

// Backward-compatibility export
export const isRtoResendTicket = isResendProductTicket;

