import db from '../lib/db';
import { supabase } from '../lib/supabase';
import type { LogisticsOrder } from '../types/logistics';
import type {
  UnifiedLogisticsOrder,
  UnifiedCustomer,
  UnifiedTrackingStatus,
  UnifiedWorkflowStage,
  WorkflowStageCounts
} from '../types/unifiedLogistics';

import { parseAndFormatLogisticsDate } from '../utils/logisticsDateUtils';
import { decodeHtmlEntities } from '../utils/textSanitizer';
import { getDeliveryDelayInfo } from '../modules/Logistics/utils/deliveryDelayUtils';
import {
  extractCustomerOrderBaseId,
  getCustomerOrderIdentifierVariants,
  areCustomerOrdersMatching
} from '../utils/orderIdUtils';
import {
  SALES_ORDERS_SYNC_INTERVAL_MS,
  createSyncOwnerId,
  fetchAllKeysetById,
  releaseCrossTabSyncLock,
  renewCrossTabSyncLock,
  shouldSkipAutoSyncDueToCooldown,
  tryAcquireCrossTabSyncLock,
  writePersistedLastSyncTimestamp
} from './logisticsSyncCoordinator';

/**
 * Normalizes phone numbers to standard 10-digit Indian mobile format or clean digit string.
 * Strips "+91", leading zeros, spaces, hyphens, and parentheses.
 */
export const normalizePhoneNumber = (raw?: string | null): string => {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
};

/**
 * Cleans order IDs by stripping leading '#' and outer quotes.
 */
export {
  extractCustomerOrderBaseId,
  getCustomerOrderIdentifierVariants,
  areCustomerOrdersMatching
};

export const cleanOrderId = (val?: string | null): string => {
  if (!val) return '';
  let str = String(val).trim();
  if (str.startsWith('#')) {
    str = str.slice(1).trim();
  }
  if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'"))) {
    str = str.slice(1, -1).trim();
  }
  if (str.startsWith('#')) {
    str = str.slice(1).trim();
  }
  return str;
};

/**
 * Standardizes raw status strings from spreadsheets, Shopify, and courier APIs
 * into unified tracking status and Influencer Logistics workflow stage.
 * Stages:
 * 1. Active — imported orders that have not yet been moved into dispatch preparation.
 * 2. Pending — orders waiting for required info (e.g. missing address, phone, or courier).
 * 3. Prepare Dispatch — orders selected by user and moved here in bulk for dispatch preparation.
 * 4. Dispatched — orders for which dispatch has actually been completed and saved.
 * 5. Tracking — dispatched orders whose shipment tracking is being monitored.
 */
export const mapToUnifiedWorkflowStage = (
  rawStatus?: string | null,
  stage?: string | null,
  awbNumber?: string | null,
  hasRequiredInfo?: boolean,
  fulfillmentStatus?: string | null,
  financialStatus?: string | null,
  remarks?: string | null
): { status: UnifiedTrackingStatus; workflowStage: UnifiedWorkflowStage } => {
  const s = (rawStatus || '').trim().toLowerCase();
  const rem = (remarks || '').trim().toLowerCase();
  const currentStage = (stage || '').trim().toLowerCase();
  const fStatus = (fulfillmentStatus || '').trim().toLowerCase();
  const finStatus = (financialStatus || '').trim().toLowerCase();
  const hasAwb = !!(awbNumber && awbNumber.trim().length > 0);

  // 0. Cancelled or Refunded
  if (
    s.includes('cancelled') || 
    s.includes('canceled') || 
    fStatus.includes('cancelled') || 
    fStatus.includes('canceled') || 
    finStatus === 'refunded' || 
    finStatus === 'voided'
  ) {
    return {
      status: 'Cancelled',
      workflowStage: 'pending' // Excluded from active queue
    };
  }

  // 1. Fulfilled orders (source fulfillment status = 'fulfilled' or stage = 'fulfilled')
  if (currentStage === 'fulfilled' || fStatus === 'fulfilled') {
    const isReturn = s.includes('rto') || s.includes('return') || rem.includes('rto') || rem.includes('return');
    const trackingStatus = hasAwb || isReturn ? resolveTrackingStatus(s, true, rem) : 'Delivered';
    const isActivelyInTransit = trackingStatus === 'In Transit' || trackingStatus === 'Out for Delivery';
    return {
      status: trackingStatus || 'Delivered',
      workflowStage: isReturn || isActivelyInTransit ? 'tracking' : 'fulfilled'
    };
  }

  // 2. Explicit stage overrides saved on the record
  if (currentStage === 'prepare_dispatch') {
    return {
      status: 'Pending',
      workflowStage: 'prepare_dispatch'
    };
  }

  if (currentStage === 'dispatched') {
    const trackingStatus = resolveTrackingStatus(s, hasAwb, rem);
    return {
      status: trackingStatus || 'Awaiting Tracking Update',
      workflowStage: 'dispatched'
    };
  }

  // 3. Stage 'tracking'
  if (currentStage === 'tracking') {
    const trackingStatus = resolveTrackingStatus(s, hasAwb, rem);
    return {
      status: trackingStatus || 'Awaiting Tracking Update',
      workflowStage: 'tracking'
    };
  }

  // 4. Status string analysis for dispatched / tracking states
  if (
    s.includes('delivered') ||
    s.includes('in transit') ||
    s.includes('transit') ||
    s.includes('shipped') ||
    s.includes('departed') ||
    s.includes('out for delivery') ||
    s.includes('rto') ||
    s.includes('returned') ||
    s.includes('exception') ||
    s.includes('failed attempt') ||
    (rem && (
      rem.includes('vehicle departed') ||
      rem.includes('arrived') ||
      rem.includes('facility') ||
      rem.includes('out for delivery') ||
      rem.includes('delivered') ||
      rem.includes('rto')
    ))
  ) {
    return {
      status: resolveTrackingStatus(s, hasAwb, rem),
      workflowStage: 'tracking'
    };
  }

  if (s.includes('dispatched')) {
    return {
      status: hasAwb ? 'In Transit' : 'Pending',
      workflowStage: hasAwb ? 'tracking' : 'dispatched'
    };
  }

  // If order has an AWB number, keep courier tracking attached
  if (hasAwb && (currentStage === 'dispatched' || currentStage === 'tracking')) {
    return {
      status: resolveTrackingStatus(s, true, rem),
      workflowStage: 'tracking'
    };
  }

  // 4. Missing required info -> Pending stage
  if (hasRequiredInfo === false) {
    return {
      status: 'Pending',
      workflowStage: 'pending'
    };
  }

  // 5. Default stage: Active (Unfulfilled customer order awaiting dispatch)
  return {
    status: 'Unfulfilled',
    workflowStage: 'active'
  };
};

export const resolveTrackingStatus = (
  s: string, 
  hasAwb: boolean, 
  remarks?: string
): UnifiedTrackingStatus => {
  const normS = (s || '').toLowerCase().trim();
  const normR = (remarks || '').toLowerCase().trim();
  const combined = `${normS} ${normR}`.trim();

  // 1. Delivered
  if (
    combined.includes('delivered to consignee') ||
    combined.includes('successfully delivered') ||
    combined.includes('delivery complete') ||
    normS === 'delivered' ||
    (normR.includes('delivered') && !normR.includes('rto') && !normR.includes('seller') && !normR.includes('origin') && !normR.includes('return'))
  ) {
    return 'Delivered';
  }

  // 2. RTO (Delivered to Seller or In Transit / Initiated)
  if (
    combined.includes('rto') || 
    combined.includes('returned') || 
    combined.includes('return to origin') ||
    combined.includes('returning to origin') ||
    combined.includes('returning_to_origin') ||
    combined.includes('returned_to_origin')
  ) {
    return 'RTO';
  }

  // 3. Out for Delivery
  if (
    combined.includes('out for delivery') || 
    combined.includes('out_for_delivery') ||
    combined.includes('dispatched for delivery') ||
    combined.includes('with delivery courier') ||
    combined.includes('run sheet created') ||
    combined.includes('runsheet')
  ) {
    return 'Out for Delivery';
  }

  // 4. In Transit (Active Courier Movement, Vehicle Departed, Facility Scans, SHIPPED)
  if (
    combined.includes('vehicle departed') ||
    combined.includes('vehicle arrived') ||
    combined.includes('arrived at destination hub') ||
    combined.includes('arrived at facility') ||
    combined.includes('arrived at hub') ||
    combined.includes('shipment received at facility') ||
    combined.includes('received at facility') ||
    combined.includes('bag received') ||
    combined.includes('reached facility') ||
    combined.includes('bag added') ||
    combined.includes('bagging') ||
    combined.includes('bagged') ||
    combined.includes('in transit') ||
    combined.includes('transit') ||
    combined.includes('departed') ||
    combined.includes('line haul') ||
    combined.includes('linehaul') ||
    combined.includes('processed') ||
    combined.includes('forwarded') ||
    combined.includes('connected') ||
    combined.includes('hub reached') ||
    normS.includes('shipped') ||
    normS.includes('dispatched') ||
    normS.includes('picked up')
  ) {
    return 'In Transit';
  }

  // 5. Failed Attempt / Consignee Unavailable
  if (
    combined.includes('failed attempt') || 
    combined.includes('customer not available') ||
    combined.includes('consignee unavailable') ||
    combined.includes('delivery attempt failed') ||
    combined.includes('customer refused') ||
    combined.includes('refused by customer') ||
    combined.includes('door closed') ||
    combined.includes('unattempted') ||
    combined.includes('rescheduled') ||
    combined.includes('address incomplete') ||
    ((normS === 'undelivered' || normS === 'failed') && !combined.includes('vehicle') && !combined.includes('arrived') && !combined.includes('facility'))
  ) {
    return 'Failed Attempt';
  }

  // 6. Delivery Exception / Delay
  if (
    combined.includes('exception') ||
    combined.includes('error') ||
    combined.includes('unable to fetch') ||
    combined.includes('sync failed') ||
    combined.includes('expired') ||
    combined.includes('delay') ||
    combined.includes('damage') ||
    combined.includes('lost') ||
    combined.includes('hold')
  ) {
    return 'Delivery Exception';
  }

  // 7. Cancelled
  if (combined.includes('cancelled') || combined.includes('canceled')) {
    return 'Cancelled';
  }

  // 8. Ready for Pickup
  if (
    combined.includes('ready for pickup') || 
    combined.includes('pickup scheduled') || 
    combined.includes('waiting_pickup') || 
    combined.includes('waiting pickup')
  ) {
    return 'Ready for Pickup';
  }

  // 9. Ready to Ship / Manifest / Info Received
  if (
    combined.includes('ready to ship') || 
    combined.includes('booked') || 
    combined.includes('manifest')
  ) {
    return 'Ready to Ship';
  }

  if (combined.includes('info received') || combined.includes('data received')) {
    return 'Info Received';
  }

  if (combined.includes('awaiting') || combined.includes('awaiting tracking update')) {
    return 'Awaiting Tracking Update';
  }

  return hasAwb ? 'Awaiting Tracking Update' : 'Not Tracked';
};

import { 
  normalizeState, 
  resolveStateFromPincode, 
  parseOrderAmount, 
  normalizeOrderPhone,
  validateCourierAwb,
  isDispatchedOrder,
  normalizeShopifyFulfillmentStatus
} from '../utils/logisticsOrderUtils';
import { normalizeCourier } from '../config/courierConfig';

/**
 * Transforms a Dexie LogisticsOrder into a Canonical UnifiedLogisticsOrder.
 */
export const fromDexieOrder = (order: LogisticsOrder): UnifiedLogisticsOrder => {
  const cleanedId = cleanOrderId(order.orderId);
  const normalizedPhone = normalizeOrderPhone(order.phoneNumber);
  const customerKey = normalizedPhone || `order_${cleanedId || order.id}`;

  const rawAmt = order.amount !== undefined && order.amount !== null ? String(order.amount).trim() : '';
  const parsedAmt = parseOrderAmount(rawAmt);
  const isAmountKnown = parsedAmt !== null;
  const amount = parsedAmt ?? 0;

  let state = normalizeState(order.state);
  if (!state && order.pincode) {
    state = resolveStateFromPincode(order.pincode);
  }
  const city = (order.city || '').trim().replace(/\b\w/g, c => c.toUpperCase());
  
  // An order has required info if customer name, address/city/pincode, and phone exist
  const hasRequiredInfo = !!(
    (order.customerName && order.customerName.trim().length > 0) &&
    (normalizedPhone.length >= 10) &&
    (order.pincode || order.city || order.address)
  );

  // Transition Protection: If an order has been marked Delivered or has verified delivery,
  // never let a stale scan or rawStatus downgrade it to Out for Delivery or In Transit.
  const isDeliveredRecord = order.status === 'Delivered' || 
                            (!!order.deliveredDate && !order.status?.toLowerCase().includes('rto') && !String((order as any).rawStatus || '').toLowerCase().includes('rto'));

  const effectiveStatusInput = isDeliveredRecord 
    ? 'DELIVERED' 
    : ((order as any).rawStatus || order.status);

  const effectiveRemarks = (order.remarks || order.lastEvent || (order as any).delhivery_remarks || '').trim();

  const { status, workflowStage } = mapToUnifiedWorkflowStage(
    effectiveStatusInput,
    order.stage,
    order.awbNumber,
    hasRequiredInfo,
    order.fulfillmentStatus,
    order.financialStatus,
    effectiveRemarks
  );

  const parsedOrderDate = parseAndFormatLogisticsDate(order.orderDate || order.uploadedAt);
  const parsedDispatchDate = parseAndFormatLogisticsDate(order.dispatchDate);
  const parsedEstDeliveryDate = parseAndFormatLogisticsDate(order.estimatedDeliveryDate);
  const parsedDeliveredDate = parseAndFormatLogisticsDate(order.deliveredDate);

  const productsSummary = order.products && order.products.trim() ? order.products.trim() : 'Standard Products';

  return {
    id: `dexie_${order.id || cleanedId}`,
    rawId: order.id,
    orderId: cleanedId,
    displayOrderId: `#${cleanedId}`,
    source: 'upload',
    customerKey,
    customerName: decodeHtmlEntities(order.customerName) || 'Customer',
    phoneNumber: normalizedPhone || (order.phoneNumber ? String(order.phoneNumber).trim() : ''),
    phone: normalizedPhone || (order.phoneNumber ? String(order.phoneNumber).trim() : ''),
    rawPhoneNumber: order.phoneNumber ? String(order.phoneNumber).trim() : undefined,
    address: decodeHtmlEntities(order.address || ''),
    shippingAddress: decodeHtmlEntities(order.address || ''),
    city: decodeHtmlEntities(city),
    shippingCity: decodeHtmlEntities(city),
    state: state,
    shippingState: state,
    pincode: order.pincode || '',
    orderDate: parsedOrderDate.isoDate || order.orderDate || '',
    orderDateDisplay: parsedOrderDate.displayDate || order.orderDateDisplay || '',
    orderType: order.orderType || 'Prepaid',
    amount: amount,
    totalAmount: amount,
    isAmountKnown: isAmountKnown,
    products: decodeHtmlEntities(productsSummary),
    productSummary: decodeHtmlEntities(productsSummary),
    totalQuantity: 1,
    courier: order.courier || '',
    awbNumber: order.awbNumber || '',
    dispatchDate: parsedDispatchDate.displayDate || order.dispatchDate || '',
    dispatchDateIso: parsedDispatchDate.isoDate || undefined,
    estimatedDeliveryDate: parsedEstDeliveryDate.displayDate || order.estimatedDeliveryDate || '',
    estimatedDeliveryDateIso: parsedEstDeliveryDate.isoDate || undefined,
    deliveredDate: parsedDeliveredDate.displayDate || order.deliveredDate || '',
    deliveredDateIso: parsedDeliveredDate.isoDate || undefined,
    remarks: decodeHtmlEntities(order.remarks || order.lastEvent || (order as any).delhivery_remarks || order.sourceStatus || order.sourceSubStatus || ''),
    batchId: order.batchId,
    batchName: order.batchName,
    fulfillmentStatus: order.fulfillmentStatus,
    sourceFulfillmentStatus: order.sourceFulfillmentStatus || order.fulfillmentStatus,
    fulfilledDate: order.fulfilledDate || ((order.fulfillmentStatus || order.sourceFulfillmentStatus || '').toLowerCase() === 'fulfilled' ? (parsedDispatchDate.displayDate || parsedOrderDate.displayDate) : undefined),
    isSourceFulfilled: (order.fulfillmentStatus || order.sourceFulfillmentStatus || '').toLowerCase() === 'fulfilled' || order.stage === 'fulfilled',
    financialStatus: order.financialStatus,
    stage: order.stage || 'order_data',
    workflowStage,
    status,
    rawStatus: (order as any).rawStatus || order.status,
    lastLocation: (order as any).lastLocation,
    lastEvent: decodeHtmlEntities(order.lastEvent || order.remarks || (order as any).delhivery_remarks || ''),
    syncedAt: order.syncedAt,
    trackingError: order.trackingError,
    syncState: order.syncState || 'idle',
    archivedAt: order.archivedAt,
    archiveReason: order.archiveReason,
    isArchived: order.stage === 'archived_legacy',
    cancellationStatus: order.cancellationStatus,
    cancellationReason: order.cancellationReason,
    cancellationNotes: order.cancellationNotes,
    cancellationRequestedAt: order.cancellationRequestedAt,
    cancellationRequestedBy: order.cancellationRequestedBy,
    cancellationConfirmedAt: order.cancellationConfirmedAt,
    cancellationConfirmedBy: order.cancellationConfirmedBy,
    cancellationDate: order.cancellationDate || order.cancellationRequestedAt,
    previousShipmentStatus: order.previousShipmentStatus,
    cancellation: order.cancellation
  };
};

/**
 * Resets the Logistics Department Data cleanly.
 * Clears:
 * 1. db.logistics_orders (Dexie customer shipment/order records)
 * 2. db.logistics_imports (imported spreadsheet tracking history)
 * 3. db.tracking_logs (courier sync logs)
 * 4. db.historical_delivery_data & db.delivery_history (associated historical delivery data)
 *
 * CRITICAL SAFETY: Does NOT touch any Supabase tables (influencers, campaigns, finance, users, etc.)!
 */
export const resetLogisticsDepartmentData = async (): Promise<{ success: boolean; clearedCount: number; error?: string }> => {
  try {
    let clearedCount = 0;
    await db.transaction(
      'rw',
      [
        db.logistics_orders,
        db.logistics_imports,
        db.tracking_logs,
        db.historical_delivery_data,
        db.delivery_history
      ],
      async () => {
        clearedCount = await db.logistics_orders.count();
        await db.logistics_orders.clear();
        await db.logistics_imports.clear();
        await db.tracking_logs.clear();
        await db.historical_delivery_data.clear();
        await db.delivery_history.clear();
      }
    );

    // Clear any local session storage caches for logistics tracking search/status
    try {
      sessionStorage.removeItem('logistics_search');
      sessionStorage.removeItem('logistics_status');
    } catch {}

    return { success: true, clearedCount };
  } catch (err: any) {
    console.error('Failed to reset logistics department data:', err);
    return { success: false, clearedCount: 0, error: err.message || 'Database transaction error' };
  }
};

/**
 * Aggregates a list of unified orders into unique canonical customers.
 * Critical: Grouping is strictly by normalized phone number (or customerKey fallback).
 * Never merge customers on name alone!
 */
export const groupOrdersIntoCustomers = (orders: UnifiedLogisticsOrder[]): UnifiedCustomer[] => {
  const map = new Map<string, UnifiedCustomer>();

  for (const order of orders) {
    const key = order.customerKey;
    if (!key) continue;

    let customer = map.get(key);
    if (!customer) {
      customer = {
        customerKey: key,
        name: order.customerName,
        phoneNumber: order.phoneNumber,
        city: order.city || '',
        state: order.state || '',
        pincode: order.pincode || '',
        address: order.address || '',
        totalOrders: 0,
        totalSpent: 0,
        deliveredOrders: 0,
        activeOrders: 0,
        exceptionOrders: 0,
        latestOrderId: order.orderId,
        latestOrderDate: order.orderDate,
        latestStatus: order.status,
        orders: []
      };
      map.set(key, customer);
    }

    customer.orders.push(order);
    customer.totalOrders += 1;

    if (order.status !== 'Cancelled') {
      customer.totalSpent += order.amount;
    }

    if (order.status === 'Delivered') {
      customer.deliveredOrders += 1;
    } else if (order.status === 'Delivery Exception' || order.status === 'Failed Attempt' || order.status === 'RTO') {
      customer.exceptionOrders += 1;
    } else {
      customer.activeOrders += 1;
    }

    if (!customer.city && order.city) customer.city = order.city;
    if (!customer.state && order.state) customer.state = order.state;
    if (!customer.pincode && order.pincode) customer.pincode = order.pincode;
    if (!customer.address && order.address) customer.address = order.address;
    if (customer.name === 'Customer' && order.customerName && order.customerName !== 'Customer') {
      customer.name = order.customerName;
    }
  }

  const customers = Array.from(map.values()).map(c => {
    c.orders.sort((a, b) => {
      const dateA = new Date(a.orderDate || 0).getTime();
      const dateB = new Date(b.orderDate || 0).getTime();
      return dateB - dateA;
    });

    if (c.orders.length > 0) {
      c.latestOrderId = c.orders[0].orderId;
      c.latestOrderDate = c.orders[0].orderDate;
      c.latestStatus = c.orders[0].status;
    }

    return c;
  });

  return customers.sort((a, b) => b.totalOrders - a.totalOrders || b.totalSpent - a.totalSpent);
};

/**
 * Calculates toolbar stage counts matching Influencer Logistics:
 * [ Active ] [ Pending ] [ Prepare Dispatch ] [ Dispatched ] [ Tracking ]
 */
export const calculateWorkflowCounts = (
  orders: UnifiedLogisticsOrder[],
  customers: UnifiedCustomer[] = []
): WorkflowStageCounts => {
  let active = 0;
  let fulfilled = 0;
  let pending = 0;
  let prepareDispatch = 0;
  let dispatched = 0;
  let tracking = 0;
  let deliveryDelays = 0;
  let archived = 0;

  for (const o of orders) {
    const delayInfo = getDeliveryDelayInfo(o);
    if (delayInfo.isDelayed) {
      deliveryDelays++;
    }
    if (o.stage === 'trash') continue;
    if (o.stage === 'archived_legacy') {
      archived++;
      continue;
    }

    if (o.workflowStage === 'fulfilled' || o.sourceFulfillmentStatus === 'fulfilled' || o.stage === 'fulfilled') {
      fulfilled++;
    } else if (o.workflowStage === 'active') {
      active++;
    } else if (o.workflowStage === 'pending') {
      pending++;
    } else if (o.workflowStage === 'prepare_dispatch') {
      prepareDispatch++;
    }

    // Both Dispatched and Tracking views represent all canonical dispatched shipments
    if (isDispatchedOrder(o)) {
      dispatched++;
      tracking++;
    }
  }

  const operationalCount = orders.filter(o => o.stage !== 'trash' && o.stage !== 'archived_legacy').length;

  return {
    active,
    fulfilled,
    pending,
    prepareDispatch,
    dispatched,
    tracking,
    deliveryDelays,
    archived,
    totalOrders: operationalCount,
    totalCustomers: customers.length,
    analytics: operationalCount
  };
};

/**
 * Bulk moves orders from Active to Prepare Dispatch in Dexie
 */
export const bulkMoveToPrepareDispatch = async (
  rawOrderIds: (number | string)[],
  batchInfo?: { batchId?: string; batchName?: string }
): Promise<{ success: boolean; movedCount: number; errors: string[] }> => {
  const errors: string[] = [];
  let movedCount = 0;

  const now = new Date();
  const dateStr = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  const batchId = batchInfo?.batchId || `batch_${Date.now()}`;
  const batchName = batchInfo?.batchName || `Batch ${dateStr}`;

  try {
    await db.transaction('rw', db.logistics_orders, async () => {
      for (const rawId of rawOrderIds) {
        let ord: LogisticsOrder | undefined;

        if (typeof rawId === 'number') {
          ord = await db.logistics_orders.get(rawId);
        } else {
          const numId = Number(String(rawId).replace('dexie_', ''));
          if (!isNaN(numId) && numId > 0) {
            ord = await db.logistics_orders.get(numId);
          }
          if (!ord) {
            const cleanId = cleanOrderId(String(rawId));
            ord = await db.logistics_orders.where('orderId').equals(cleanId).first();
          }
        }

        if (!ord || !ord.id) {
          errors.push(`Order ID #${rawId} not found`);
          continue;
        }

        // Validate eligibility: exclude cancelled or already dispatched/tracking orders
        if (ord.stage === 'tracking' || ord.stage === 'dispatched') {
          errors.push(`Order #${ord.orderId} is already dispatched or in tracking`);
          continue;
        }

        const fStatus = (ord.fulfillmentStatus || '').toLowerCase();
        const curStatus = (ord.status || '').toLowerCase();
        if (fStatus === 'cancelled' || curStatus === 'cancelled') {
          errors.push(`Order #${ord.orderId} is cancelled`);
          continue;
        }

        // Update stage to prepare_dispatch with batch grouping metadata
        await db.logistics_orders.update(ord.id, {
          stage: 'prepare_dispatch' as any,
          batchId: ord.batchId || batchId,
          batchName: ord.batchName || batchName
        });
        movedCount++;
      }
    });

    return {
      success: movedCount > 0,
      movedCount,
      errors
    };
  } catch (err: any) {
    return {
      success: false,
      movedCount,
      errors: [err.message || 'Transaction error moving orders to Prepare Dispatch']
    };
  }
};

export interface DispatchOrderPayload {
  rawId: number;
  courier: string;
  awbNumber: string;
  dispatchDate?: string;
  dispatchTime?: string;
  estimatedDeliveryDate?: string;
  batchId?: string;
  batchName?: string;
}

/**
 * Executes dispatch for a single order idempotently.
 * 1. Validates courier and AWB format
 * 2. Updates local Dexie database (stage: 'dispatched', status: 'Awaiting Tracking Update')
 * 3. Upserts canonical shipment record to Supabase customer_tracking_shipments
 * 4. Updates Supabase sales_orders dispatch_status
 */
export const executeDispatchOrder = async (
  payload: DispatchOrderPayload
): Promise<{ success: boolean; error?: string }> => {
  try {
    const ord = await db.logistics_orders.get(payload.rawId);
    if (!ord) {
      return { success: false, error: 'Order not found in database' };
    }

    // 1. Validate courier & AWB
    const val = validateCourierAwb(payload.courier, payload.awbNumber);
    if (!val.valid) {
      return { success: false, error: val.error };
    }

    const cleanAwb = payload.awbNumber.trim();
    const normalizedCourier = normalizeCourier(payload.courier);
    const nowIso = new Date().toISOString();
    const dDate = payload.dispatchDate || nowIso.slice(0, 10);

    // 2. Update local Dexie record idempotently
    await db.logistics_orders.update(payload.rawId, {
      courier: normalizedCourier,
      awbNumber: cleanAwb,
      stage: 'dispatched' as any,
      status: 'Awaiting Tracking Update',
      dispatchDate: dDate,
      estimatedDeliveryDate: payload.estimatedDeliveryDate || ord.estimatedDeliveryDate,
      batchId: payload.batchId || ord.batchId,
      batchName: payload.batchName || ord.batchName,
      syncedAt: nowIso
    });

    // 3. Upsert canonical shipment record to Supabase customer_tracking_shipments
    const cleanedId = cleanOrderId(ord.orderId);
    try {
      await supabase.from('customer_tracking_shipments').upsert({
        order_id: cleanedId,
        display_order_id: `#${cleanedId}`,
        awb_number: cleanAwb,
        courier: normalizedCourier,
        status: 'Awaiting Tracking Update',
        raw_status: 'DISPATCHED',
        status_source: 'DISPATCH_WORKFLOW',
        source_type: 'CUSTOMER_ORDER',
        dispatch_date: dDate,
        estimated_delivery_date: payload.estimatedDeliveryDate || ord.estimatedDeliveryDate || null,
        customer_name: ord.customerName || 'Customer',
        phone_number: ord.phoneNumber || '',
        address: ord.address || '',
        state: ord.state || '',
        city: ord.city || '',
        pincode: ord.pincode || '',
        products: ord.products || '',
        amount: parseOrderAmount(ord.amount) || 0,
        order_type: ord.orderType || 'Prepaid',
        batch_id: payload.batchId || ord.batchId || null,
        batch_name: payload.batchName || ord.batchName || null,
        updated_at: nowIso
      }, { onConflict: 'courier,awb_number' });
    } catch (sbErr) {
      console.warn('Supabase customer_tracking_shipments upsert warning:', sbErr);
    }

    // 4. Update Supabase sales_orders dispatch_status if matching order exists
    try {
      await supabase.from('sales_orders').update({
        dispatch_status: 'DISPATCHED',
        dispatch_date: dDate,
        updated_at: nowIso
      }).eq('order_id', cleanedId);
    } catch (soErr) {
      console.warn('Supabase sales_orders update warning:', soErr);
    }

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to complete dispatch' };
  }
};

/**
 * Bulk executes dispatch for multiple orders.
 */
export const executeBulkDispatchOrders = async (
  items: Array<{ rawId: number; courier: string; awbNumber: string; batchId?: string; batchName?: string }>
): Promise<{ success: boolean; dispatchedCount: number; errors: string[] }> => {
  const errors: string[] = [];
  let dispatchedCount = 0;

  for (const item of items) {
    const res = await executeDispatchOrder(item);
    if (res.success) {
      dispatchedCount++;
    } else {
      errors.push(`Order ID ${item.rawId}: ${res.error}`);
    }
  }

  return {
    success: dispatchedCount > 0,
    dispatchedCount,
    errors
  };
};

/**
 * Backward compatibility alias for single confirm dispatch.
 */
export const confirmOrderDispatch = async (payload: {
  rawId: number;
  courier: string;
  awbNumber: string;
  dispatchDate?: string;
  estimatedDeliveryDate?: string;
  batchId?: string;
  batchName?: string;
}): Promise<{ success: boolean; error?: string }> => {
  return executeDispatchOrder(payload);
};

/**
 * Return orders back from Prepare Dispatch to Active
 */
export const returnToActiveStage = async (rawIds: number[] | number): Promise<boolean> => {
  const ids = Array.isArray(rawIds) ? rawIds : [rawIds];
  try {
    await db.transaction('rw', db.logistics_orders, async () => {
      for (const id of ids) {
        await db.logistics_orders.update(id, {
          stage: 'order_data' as any,
          batchId: undefined,
          batchName: undefined
        });
      }
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * Result of Sales-to-Logistics order synchronization
 */
export interface SalesLogisticsSyncResult {
  insertedCount: number;
  updatedCount: number;
  activeCount: number;
  fulfilledCount: number;
  pendingCount: number;
  preservedWorkflowCount: number;
  skippedDeletedCount?: number;
}

/**
 * Synchronizes orders uploaded via the Sales Department into Dexie Logistics DB.
 * Implements strict, idempotent workflow stage routing:
 * - Genuinely unfulfilled eligible orders -> Active
 * - Source fulfilled orders (e.g. fulfilled outside Logistics or in Shopify) -> Fulfilled
 * - Orders lacking required info -> Pending
 * - Existing orders in prepare_dispatch, dispatched, or tracking are PRESERVED and never reset to Active
 * - Couriers, AWBs, and tracking data are safely preserved
 */
export const syncSalesUploadToLogistics = async (
  consolidatedOrders: any[]
): Promise<SalesLogisticsSyncResult> => {
  if (!consolidatedOrders || consolidatedOrders.length === 0) {
    return {
      insertedCount: 0,
      updatedCount: 0,
      activeCount: 0,
      fulfilledCount: 0,
      pendingCount: 0,
      preservedWorkflowCount: 0
    };
  }

  const existingRecords = await db.logistics_orders.toArray();
  const existingMap = new Map<string, LogisticsOrder>();
  existingRecords.forEach(rec => {
    const cid = cleanOrderId(rec.orderId);
    if (cid) {
      const lower = cid.toLowerCase();
      existingMap.set(lower, rec);
      const base = extractCustomerOrderBaseId(cid).toLowerCase();
      if (base && !existingMap.has(base)) {
        existingMap.set(base, rec);
      }
    }
  });

  let insertedCount = 0;
  let updatedCount = 0;
  let activeCount = 0;
  let fulfilledCount = 0;
  let pendingCount = 0;
  let preservedWorkflowCount = 0;
  let skippedDeletedCount = 0;

  const toAdd: LogisticsOrder[] = [];
  const toPut: LogisticsOrder[] = [];
  const seenInBatch = new Map<string, LogisticsOrder>();

  for (const order of consolidatedOrders) {
    const cleanId = cleanOrderId(order.order_id);
    if (!cleanId) continue;
    const lowerId = cleanId.toLowerCase();
    const baseId = extractCustomerOrderBaseId(cleanId).toLowerCase();

    // Match existing Dexie record or an order already processed earlier in this batch
    const existing = existingMap.get(lowerId) || 
                     (baseId ? existingMap.get(baseId) : undefined) ||
                     seenInBatch.get(lowerId) ||
                     (baseId ? seenInBatch.get(baseId) : undefined);

    const fStatusRaw = (order.fulfillment_status || '').toLowerCase().trim();
    const isFulfilled = fStatusRaw === 'fulfilled' || 
                        fStatusRaw === 'shipped' || 
                        fStatusRaw === 'delivered' || 
                        (order as any).stage === 'fulfilled' ||
                        (order as any).order_status === 'FULFILLED';
    const cleanPhone = normalizePhoneNumber(order.phone);

    const hasRequiredInfo = !!(
      order.customer_name &&
      order.customer_name.trim().length > 0 &&
      order.customer_name !== '-' &&
      order.customer_name !== 'Customer' &&
      cleanPhone.length >= 10 &&
      (order.pincode || order.city || order.address)
    );

    const parsedOrderDate = parseAndFormatLogisticsDate(order.order_date || order.original_order_date);
    const orderDate = parsedOrderDate.isoDate || order.order_date || new Date().toISOString().slice(0, 10);
    const orderDateDisplay = parsedOrderDate.displayDate || orderDate;
    const fulfilledDate = order.fulfilled_date || (isFulfilled ? orderDateDisplay : undefined);

    if (!existing) {
      // CASE 1: Brand new order from Sales
      let stage: 'active' | 'fulfilled' | 'pending' | 'tracking' | 'dispatched' | 'order_data' = 'active';
      let status = 'Unfulfilled';

      const isConfirmedCancelled = order.status === 'Cancelled' || 
                                   order.fulfillment_status === 'cancelled' || 
                                   order.cancellationStatus === 'Completed' ||
                                   (order as any).isCancelled;

      const isRtoOrder = (order.rawStatus || (order as any).raw_status || '').toLowerCase().includes('return') ||
                         (order.rawStatus || (order as any).raw_status || '').toLowerCase().includes('rto') ||
                         (order.status || '').toLowerCase().includes('rto') ||
                         (order.status || '').toLowerCase().includes('return');

      const isDeliveredOrder = !isRtoOrder && (
        (order.status || '').toLowerCase() === 'delivered' ||
        (order.rawStatus || (order as any).raw_status || '').toLowerCase() === 'delivered'
      );

      if (isConfirmedCancelled) {
        stage = 'order_data';
        status = 'Cancelled';
      } else if (isRtoOrder) {
        stage = 'tracking';
        status = order.status || 'RTO';
      } else if (isDeliveredOrder) {
        stage = 'fulfilled';
        status = 'Delivered';
        fulfilledCount++;
      } else if (isFulfilled) {
        stage = 'fulfilled';
        status = 'Fulfilled';
        fulfilledCount++;
      } else if (order.stage === 'tracking' || (order.awb_number && order.stage !== 'active')) {
        stage = 'tracking';
        status = order.status || 'Awaiting Tracking Update';
      } else if (!hasRequiredInfo) {
        stage = 'pending';
        status = 'Pending';
        pendingCount++;
      } else {
        stage = 'active';
        status = 'Unfulfilled';
        activeCount++;
      }

      const newRec: Partial<LogisticsOrder> = {
        orderId: cleanId,
        customerName: order.customer_name && order.customer_name !== '-' ? order.customer_name : 'Customer',
        phoneNumber: cleanPhone || order.phone || '',
        address: order.address && order.address !== '-' ? order.address : '',
        city: order.city && order.city !== '-' ? order.city : '',
        state: order.state && order.state !== '-' ? normalizeState(order.state) : '',
        pincode: order.pincode && order.pincode !== '-' ? order.pincode : '',
        products: order.order_formatted || order.product_name || 'Standard Products',
        amount: String(order.price || '0'),
        orderType: order.payment_mode || 'Prepaid',
        awbNumber: order.awb_number || undefined,
        courier: order.courier ? normalizeCourier(order.courier) : undefined,
        dispatchDate: order.dispatch_date,
        estimatedDeliveryDate: order.estimated_delivery_date || (order as any).estimatedDeliveryDate,
        deliveredDate: order.delivered_date || (order as any).deliveredDate,
        stage,
        status,
        rawStatus: (order as any).rawStatus || (order as any).raw_status || status,
        sourceStatus: (order as any).sourceStatus || status,
        lastLocation: (order as any).lastLocation || (order as any).last_location,
        remarks: order.remarks,
        uploadedAt: new Date().toISOString(),
        orderDate,
        orderDateDisplay,
        fulfilledDate,
        fulfillmentStatus: isFulfilled ? 'Fulfilled' : (fStatusRaw.includes('partial') ? 'Partially Fulfilled' : 'Unfulfilled'),
        sourceFulfillmentStatus: isFulfilled ? 'Fulfilled' : (fStatusRaw.includes('partial') ? 'Partially Fulfilled' : 'Unfulfilled'),
        financialStatus: order.financial_status,
        batchId: order.batchId,
        batchName: order.batchName,
        cancellationStatus: order.cancellationStatus,
        cancellationReason: order.cancellationReason,
        cancellationNotes: order.cancellationNotes,
        cancellationRequestedAt: order.cancellationRequestedAt,
        cancellationRequestedBy: order.cancellationRequestedBy,
        cancellationConfirmedAt: order.cancellationConfirmedAt,
        cancellationConfirmedBy: order.cancellationConfirmedBy,
        cancellationDate: order.cancellationDate,
        previousShipmentStatus: order.previousShipmentStatus,
        cancellation: order.cancellation
      };

      const addedRec = newRec as LogisticsOrder;
      toAdd.push(addedRec);
      seenInBatch.set(lowerId, addedRec);
      if (baseId) seenInBatch.set(baseId, addedRec);
      insertedCount++;
    } else {
      // CASE 2: Re-import / existing order in Logistics
      if (existing.stage === 'trash' || existing.status === 'Deleted') {
        // STRICT TOMBSTONE POLICY:
        // Order was deleted from Sales/Logistics. Do NOT silently recreate or resurrect it from a stale CSV upload!
        skippedDeletedCount++;
        continue;
      }

      const patch: Partial<LogisticsOrder> = {};
      const isConfirmedCancelled = order.status === 'Cancelled' || 
                                   order.fulfillment_status === 'cancelled' || 
                                   order.cancellationStatus === 'Completed' ||
                                   (order as any).isCancelled;

      if (isConfirmedCancelled) {
        patch.status = 'Cancelled';
        patch.cancellationStatus = 'Completed';
        patch.fulfillmentStatus = 'cancelled';
        patch.sourceFulfillmentStatus = 'cancelled';
        if (order.cancellationReason) patch.cancellationReason = order.cancellationReason;
        if (order.cancellationNotes) patch.cancellationNotes = order.cancellationNotes;
        if (order.cancellationRequestedAt) patch.cancellationRequestedAt = order.cancellationRequestedAt;
        if (order.cancellationRequestedBy) patch.cancellationRequestedBy = order.cancellationRequestedBy;
        if (order.cancellationConfirmedAt) patch.cancellationConfirmedAt = order.cancellationConfirmedAt;
        if (order.cancellationConfirmedBy) patch.cancellationConfirmedBy = order.cancellationConfirmedBy;
        if (order.cancellationDate) patch.cancellationDate = order.cancellationDate;
        if (order.previousShipmentStatus) patch.previousShipmentStatus = order.previousShipmentStatus;
        if (order.cancellation) patch.cancellation = order.cancellation;
      } else if (existing.status === 'Cancelled' || existing.cancellationStatus === 'Completed') {
        // STRICT RULE: Never revert confirmed cancelled orders back to active!
        patch.status = 'Cancelled';
        patch.cancellationStatus = 'Completed';
      }

      const isIncomingRto = (order.rawStatus || (order as any).raw_status || '').toLowerCase().includes('return') ||
                            (order.rawStatus || (order as any).raw_status || '').toLowerCase().includes('rto') ||
                            (order.status || '').toLowerCase().includes('rto') ||
                            (order.status || '').toLowerCase().includes('return');

      const isIncomingDelivered = !isIncomingRto && (
        (order.status || '').toLowerCase() === 'delivered' ||
        (order.rawStatus || (order as any).raw_status || '').toLowerCase() === 'delivered'
      );

      const inWorkflow = existing.stage === 'prepare_dispatch' || 
                         existing.stage === 'dispatched' || 
                         existing.stage === 'tracking';

      if (isIncomingRto) {
        patch.stage = 'tracking';
        patch.status = order.status || 'RTO';
        patch.rawStatus = order.rawStatus || (order as any).raw_status || 'RETURNED_TO_ORIGIN';
        if (order.awb_number) patch.awbNumber = order.awb_number;
        if (order.courier) patch.courier = normalizeCourier(order.courier);
        if (order.dispatch_date) patch.dispatchDate = order.dispatch_date;
        if (isFulfilled) {
          patch.fulfillmentStatus = 'Fulfilled';
          patch.sourceFulfillmentStatus = 'Fulfilled';
        }
      } else if (isIncomingDelivered) {
        patch.stage = 'fulfilled';
        patch.status = 'Delivered';
        patch.rawStatus = 'DELIVERED';
        if (order.awb_number) patch.awbNumber = order.awb_number;
        if (order.courier) patch.courier = normalizeCourier(order.courier);
        if (order.dispatch_date) patch.dispatchDate = order.dispatch_date;
        if (order.delivered_date) patch.deliveredDate = order.delivered_date;
        if (order.remarks) patch.remarks = order.remarks;
        patch.fulfillmentStatus = 'Fulfilled';
        patch.sourceFulfillmentStatus = 'Fulfilled';
      } else if (inWorkflow) {
        // Synchronize canonical AWB and courier from authoritative cloud shipments
        if (order.awb_number) {
          patch.awbNumber = order.awb_number;
        }
        if (order.courier) {
          patch.courier = normalizeCourier(order.courier);
        }
        if (order.status && order.status !== 'Unfulfilled') {
          const curStatus = existing.status || '';
          if ((curStatus === 'Delivered' || curStatus === 'RTO Delivered to Seller') && order.status !== curStatus && !order.status.includes('RTO')) {
            console.warn(`[WORKFLOW SYNC PROTECTION] Preserving ${curStatus} for order #${existing.orderId}, ignoring ${order.status}`);
          } else {
            patch.status = order.status;
          }
        }
        if (order.lastLocation || order.last_location) {
          (patch as any).lastLocation = order.lastLocation || order.last_location;
        }
        if (order.remarks) {
          patch.remarks = order.remarks;
        }
        preservedWorkflowCount++;
        if (isFulfilled) {
          patch.fulfillmentStatus = 'Fulfilled';
          patch.sourceFulfillmentStatus = 'Fulfilled';
          if (!existing.fulfilledDate) patch.fulfilledDate = fulfilledDate;
        }
      } else if (isFulfilled) {
        patch.stage = 'fulfilled';
        patch.status = 'Fulfilled';
        patch.fulfillmentStatus = 'Fulfilled';
        patch.sourceFulfillmentStatus = 'Fulfilled';
        if (!existing.fulfilledDate) patch.fulfilledDate = fulfilledDate;
        fulfilledCount++;
      } else if (order.stage === 'tracking' || order.awb_number) {
        patch.stage = 'tracking';
        const effectiveRem = order.remarks || (order as any).lastEvent || existing.remarks || (existing as any).lastEvent || '';
        const effectiveRaw = order.rawStatus || (order as any).raw_status || existing.rawStatus || '';
        const resolved = resolveTrackingStatus(order.status || effectiveRaw, true, effectiveRem);
        patch.status = resolved;
        if (order.awb_number) patch.awbNumber = order.awb_number;
        if (order.courier) patch.courier = normalizeCourier(order.courier);
        if (order.dispatch_date) patch.dispatchDate = order.dispatch_date;
        if (order.estimated_delivery_date) patch.estimatedDeliveryDate = order.estimated_delivery_date;
        if (order.delivered_date) patch.deliveredDate = order.delivered_date;
        if (effectiveRem) {
          patch.remarks = effectiveRem;
          patch.lastEvent = effectiveRem;
        }
      } else if (existing.stage === 'fulfilled') {
        patch.stage = 'fulfilled';
        patch.status = 'Fulfilled';
      } else if (existing.stage === 'pending' && hasRequiredInfo) {
        patch.stage = 'active';
        patch.status = 'Unfulfilled';
        activeCount++;
      }

      if ((order.rawStatus || (order as any).raw_status) && !patch.rawStatus) {
        patch.rawStatus = order.rawStatus || (order as any).raw_status;
      }
      if (order.remarks) {
        patch.remarks = order.remarks;
        patch.lastEvent = order.remarks;
      }
      if (((order as any).lastLocation || (order as any).last_location) && !(existing as any).lastLocation) {
        (patch as any).lastLocation = (order as any).lastLocation || (order as any).last_location;
      }

      // Safe field updates: never overwrite valid existing values with blanks/empty
      if (order.customer_name && order.customer_name !== '-' && order.customer_name !== 'Customer') {
        patch.customerName = order.customer_name;
      }
      if (cleanPhone && cleanPhone.length >= 10) {
        patch.phoneNumber = cleanPhone;
      }
      if (order.address && order.address !== '-') {
        patch.address = order.address;
      }
      if (order.city && order.city !== '-') {
        patch.city = order.city;
      }
      if (order.state && order.state !== '-') {
        patch.state = normalizeState(order.state);
      }
      if (order.pincode && order.pincode !== '-') {
        patch.pincode = order.pincode;
      }
      if (order.order_formatted || order.product_name) {
        patch.products = order.order_formatted || order.product_name;
      }
      if (order.price && Number(order.price) > 0) {
        patch.amount = String(order.price);
      }
      if (order.payment_mode) {
        patch.orderType = order.payment_mode;
      }
      if (order.financial_status) {
        patch.financialStatus = order.financial_status;
      }

      // Preserve courier/AWB if already set in Logistics; only attach incoming AWB if existing had none
      if (!existing.awbNumber && order.awb_number) {
        patch.awbNumber = order.awb_number;
        if (order.courier) patch.courier = normalizeCourier(order.courier);
      }

      if (Object.keys(patch).length > 0 && existing.id) {
        toPut.push({ ...existing, ...patch });
        updatedCount++;
      }
    }
  }

  // High-performance chunked bulk writes (avoids browser transaction timeout on large order sets)
  const CHUNK_SIZE = 500;
  for (let i = 0; i < toAdd.length; i += CHUNK_SIZE) {
    await db.logistics_orders.bulkAdd(toAdd.slice(i, i + CHUNK_SIZE));
  }
  for (let i = 0; i < toPut.length; i += CHUNK_SIZE) {
    await db.logistics_orders.bulkPut(toPut.slice(i, i + CHUNK_SIZE));
  }

  // Dispatch custom window event so any mounted Logistics views re-check or update
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('velmora:sales_orders_synced', {
      detail: { insertedCount, updatedCount, activeCount, fulfilledCount, preservedWorkflowCount, skippedDeletedCount, timestamp: Date.now() }
    }));
  }

  return {
    insertedCount,
    updatedCount,
    activeCount,
    fulfilledCount,
    pendingCount,
    preservedWorkflowCount,
    skippedDeletedCount
  };
};

/**
 * Automatically synchronizes all canonical website orders from Supabase sales_orders
 * into the local Dexie db.logistics_orders table.
 * Guarantees that any order imported in Sales is reflected in Logistics, even after
 * browser refresh, sign-in, or multi-device access.
 * Safely excludes deleted orders and synchronizes deletions to Dexie.
 */
let isSyncInProgress = false;
let syncPromise: Promise<SalesLogisticsSyncResult> | null = null;
let lastSyncTimestamp = 0;
const MIN_SYNC_INTERVAL_MS = SALES_ORDERS_SYNC_INTERVAL_MS;

const createEmptySyncResult = (): SalesLogisticsSyncResult => ({
  insertedCount: 0,
  updatedCount: 0,
  activeCount: 0,
  fulfilledCount: 0,
  pendingCount: 0,
  preservedWorkflowCount: 0,
  skippedDeletedCount: 0
});

export const syncSalesOrdersFromSupabase = async (options?: { force?: boolean }): Promise<SalesLogisticsSyncResult> => {
  const force = options?.force ?? false;
  const now = Date.now();

  // Concurrency lock: return existing in-flight sync promise
  if (isSyncInProgress && syncPromise) {
    return syncPromise;
  }

  // Persistent 5-minute cooldown check unless explicitly forced by user refresh
  if (
    shouldSkipAutoSyncDueToCooldown({
      force,
      now,
      inMemoryLastSync: lastSyncTimestamp,
      minIntervalMs: MIN_SYNC_INTERVAL_MS
    })
  ) {
    return createEmptySyncResult();
  }

  // Cross-tab lock coordination via localStorage
  const ownerId = createSyncOwnerId('logistics_sync');
  const lockResult = tryAcquireCrossTabSyncLock({ ownerId, force, now });
  if (!lockResult.acquired) {
    return createEmptySyncResult();
  }

  isSyncInProgress = true;
  syncPromise = (async () => {
    try {
      const allSalesOrders = await fetchAllKeysetById<any>(async (lastId, limit) => {
        let query = supabase
          .from('sales_orders')
          .select('id, order_id, order_date, customer_name, phone, state, city, pincode, order_total, payment_mode, order_status, dispatch_status, dispatch_date, extra_data')
          .eq('channel', 'WEBSITE')
          .order('id', { ascending: true })
          .limit(limit);

        if (lastId) {
          query = query.gt('id', lastId);
        }

        const { data, error } = await query;
        return { data, error };
      }, 1000);

      renewCrossTabSyncLock({ ownerId });

      // Fetch all customer tracking shipments from Supabase (keyset paginated) excluding soft-deleted records
      const shipmentsData = await fetchAllKeysetById<any>(async (lastId, limit) => {
        let query = supabase
          .from('customer_tracking_shipments')
          .select('id, order_id, display_order_id, status, raw_status, remarks, last_location, tracking_date_time, address, awb_number, courier, dispatch_date, estimated_delivery_date, delivered_date')
          .neq('status', 'Order Deleted')
          .neq('raw_status', 'DELETED')
          .order('id', { ascending: true })
          .limit(limit);

        if (lastId) {
          query = query.gt('id', lastId);
        }

        const { data, error } = await query;
        return { data, error };
      }, 1000);

      renewCrossTabSyncLock({ ownerId });

    // Separate active canonical orders from deleted/tombstoned orders
    const activeSalesOrders = allSalesOrders.filter(so => 
      so.order_status !== 'DELETED' && !so.extra_data?.is_deleted
    );
    const deletedSalesOrders = allSalesOrders.filter(so => 
      so.order_status === 'DELETED' || so.extra_data?.is_deleted
    );

    // Build exhaustive set of all deleted order IDs, base IDs, and aliases
    const deletedVariantSet = new Set<string>();
    deletedSalesOrders.forEach(so => {
      getCustomerOrderIdentifierVariants(so.order_id).forEach(v => deletedVariantSet.add(v.toLowerCase()));
      const base = extractCustomerOrderBaseId(so.order_id).toLowerCase();
      if (base) deletedVariantSet.add(base);
    });

    // Known obsolete/unrelated IDs explicitly identified by business
    const knownStaleIds = new Set([
      '10781', '10599', '10764', 'tgb8', 'kab10',
      'jr10781', 'jr10599', 'jr10764', '#tgb8', '#kab10',
      '#jr10781', '#jr10599', '#jr10764'
    ]);

    // Build valid set of all active sales orders from Supabase (the single source of truth)
    const validSalesOrderKeys = new Set<string>();
    activeSalesOrders.forEach(so => {
      const c = cleanOrderId(so.order_id).toLowerCase();
      if (c) validSalesOrderKeys.add(c);
      const b = extractCustomerOrderBaseId(so.order_id).toLowerCase();
      if (b) validSalesOrderKeys.add(b);
      getCustomerOrderIdentifierVariants(so.order_id).forEach(v => validSalesOrderKeys.add(v.toLowerCase()));
    });

    // Build map of fulfillment states from active sales orders
    const salesOrderFulfillmentMap = new Map<string, { isFulfilled: boolean; fStatus: string }>();
    activeSalesOrders.forEach(so => {
      const c = cleanOrderId(so.order_id).toLowerCase();
      const extra = so.extra_data || {};
      const normExtraFStatus = normalizeShopifyFulfillmentStatus(extra.fulfillment_status);
      const isSourceFulfilled = normExtraFStatus === 'Fulfilled' || 
                                String(extra.fulfillment_status || '').toLowerCase() === 'fulfilled' ||
                                so.order_status === 'FULFILLED' ||
                                so.dispatch_status === 'DELIVERED';
      const info = {
        isFulfilled: isSourceFulfilled,
        fStatus: isSourceFulfilled ? 'Fulfilled' : (normExtraFStatus || 'Unfulfilled')
      };
      if (c) salesOrderFulfillmentMap.set(c, info);
      const b = extractCustomerOrderBaseId(so.order_id).toLowerCase();
      if (b) salesOrderFulfillmentMap.set(b, info);
    });

    // Reconcile Dexie: Any order in Dexie that does not exist in valid active sales orders from Supabase
    // or that matches a deleted/stale ID must be trashed/removed!
    // Also, reconcile fulfillment states: if Sales has marked an order Fulfilled, promote Dexie record.
    const dexieAll = await db.logistics_orders.toArray();
    const dexieUpdates: LogisticsOrder[] = [];
    for (const rec of dexieAll) {
      if (!rec.id) continue;
      const cId = cleanOrderId(rec.orderId).toLowerCase();
      const bId = extractCustomerOrderBaseId(rec.orderId).toLowerCase();

      const isKnownStale = knownStaleIds.has(cId) || (bId && knownStaleIds.has(bId));
      const isDeletedVariant = deletedVariantSet.has(cId) || (bId && deletedVariantSet.has(bId));
      const isValidSalesOrder = validSalesOrderKeys.has(cId) || (bId && validSalesOrderKeys.has(bId));

      // If active/unfulfilled in Dexie but not in Supabase sales_orders, or is known stale/deleted:
      if (isKnownStale || isDeletedVariant || !isValidSalesOrder) {
        if (rec.stage !== 'trash' || rec.status !== 'Deleted') {
          dexieUpdates.push({
            ...rec,
            stage: 'trash',
            status: 'Deleted',
            deletedAt: new Date().toISOString(),
            trashReason: isKnownStale ? 'Obsolete order purged from Logistics' : 'Synchronized with Supabase Sales orders'
          });
        }
      } else {
        const salesInfo = salesOrderFulfillmentMap.get(cId) || (bId ? salesOrderFulfillmentMap.get(bId) : undefined);
        const isRtoRec = (rec.status || '').toLowerCase().includes('rto') ||
                         (rec.status || '').toLowerCase().includes('return') ||
                         ((rec as any).rawStatus || '').toLowerCase().includes('rto') ||
                         ((rec as any).rawStatus || '').toLowerCase().includes('return');
        if (!isRtoRec && salesInfo?.isFulfilled && (rec.stage === 'active' || (rec.status || '').toLowerCase() === 'unfulfilled')) {
          dexieUpdates.push({
            ...rec,
            stage: 'fulfilled',
            status: 'Fulfilled',
            fulfillmentStatus: 'Fulfilled',
            sourceFulfillmentStatus: 'Fulfilled',
            fulfilledDate: rec.fulfilledDate || rec.orderDateDisplay || rec.orderDate
          });
        }
      }
    }

    if (dexieUpdates.length > 0) {
      const CHUNK_SIZE = 500;
      for (let i = 0; i < dexieUpdates.length; i += CHUNK_SIZE) {
        await db.logistics_orders.bulkPut(dexieUpdates.slice(i, i + CHUNK_SIZE));
      }
    }

    if (activeSalesOrders.length === 0) {
      return {
        insertedCount: 0,
        updatedCount: 0,
        activeCount: 0,
        fulfilledCount: 0,
        pendingCount: 0,
        preservedWorkflowCount: 0,
        skippedDeletedCount: dexieAll.length
      };
    }
    
    // Build tracking enrichment lookup map from customer_tracking_shipments
    // Prioritize authoritative sources, valid format AWBs, and newest records
    const sortedShipments = [...(shipmentsData || [])].sort((a, b) => {
      const sourceScore = (s: any) => {
        const src = (s.status_source || '').toUpperCase();
        if (src.includes('DELHIVERY') || src.includes('COURIER_REPORT')) return 100;
        if (src.includes('DISPATCH_WORKFLOW')) return 80;
        if (src.includes('TRACK_ORDER_MODAL')) return 50;
        return 10;
      };
      const scoreDiff = sourceScore(a) - sourceScore(b);
      if (scoreDiff !== 0) return scoreDiff;

      const isDummyAwb = (s: any) => String(s.awb_number || '').endsWith('999999');
      if (isDummyAwb(a) && !isDummyAwb(b)) return -1;
      if (!isDummyAwb(a) && isDummyAwb(b)) return 1;

      const timeA = new Date(a.updated_at || a.created_at || 0).getTime();
      const timeB = new Date(b.updated_at || b.created_at || 0).getTime();
      return timeA - timeB;
    });

    const shipmentMap = new Map<string, any>();
    sortedShipments.forEach(s => {
      const rawId = s.order_id || s.display_order_id;
      if (!rawId) return;
      const cId = cleanOrderId(rawId).toLowerCase();
      if (cId) shipmentMap.set(cId, s);
      const bId = extractCustomerOrderBaseId(rawId).toLowerCase();
      if (bId) shipmentMap.set(bId, s);
    });

    const transformedSales = activeSalesOrders.map(so => {
      const cleanId = cleanOrderId(so.order_id).toLowerCase();
      const baseId = extractCustomerOrderBaseId(so.order_id).toLowerCase();
      const existingShipment = shipmentMap.get(cleanId) || (baseId ? shipmentMap.get(baseId) : undefined);
      const extra = so.extra_data || {};

      const cData = extra.cancellation || {};
      const isConfirmedCancelled = so.order_status === 'CANCELLED' || 
                                   cData.status === 'CANCELLED' || 
                                   extra.fulfillment_status === 'cancelled';
      const isPendingCancellation = cData.status === 'PENDING_LOGISTICS_APPROVAL';

      const normExtraFStatus = normalizeShopifyFulfillmentStatus(extra.fulfillment_status);
      const isSourceFulfilled = normExtraFStatus === 'Fulfilled' || 
                                String(extra.fulfillment_status || '').toLowerCase() === 'fulfilled' ||
                                so.order_status === 'FULFILLED' ||
                                so.dispatch_status === 'DELIVERED';

      const hasShipment = !isConfirmedCancelled && !!existingShipment;
      const isDispatched = !isConfirmedCancelled && (hasShipment || (so.dispatch_status === 'DISPATCHED' && !!extra.awb_number));

      const isShipmentRto = existingShipment && (
        (existingShipment.raw_status || '').toLowerCase().includes('return') ||
        (existingShipment.raw_status || '').toLowerCase().includes('rto') ||
        (existingShipment.status || '').toLowerCase().includes('rto') ||
        (existingShipment.status || '').toLowerCase().includes('return')
      );

      const isShipmentDelivered = existingShipment && !isShipmentRto && (
        (existingShipment.status || '').toLowerCase() === 'delivered' ||
        (existingShipment.raw_status || '').toLowerCase() === 'delivered'
      );

      const fStatus = isConfirmedCancelled 
        ? 'cancelled' 
        : (isSourceFulfilled ? 'Fulfilled' : (normExtraFStatus === 'Partially Fulfilled' ? 'Partially Fulfilled' : (isDispatched ? 'dispatched' : 'Unfulfilled')));

      let status = 'Unfulfilled';
      let rawStatus = 'Unfulfilled';

      if (isConfirmedCancelled) {
        status = 'Cancelled';
        rawStatus = 'CANCELLED';
      } else if (isShipmentRto) {
        const rawUpper = (existingShipment.raw_status || '').toUpperCase();
        if (rawUpper === 'RETURNED_TO_ORIGIN' || (existingShipment.status || '').toLowerCase().includes('delivered to seller')) {
          status = 'RTO Delivered to Seller';
        } else if (rawUpper === 'RETURNING_TO_ORIGIN' || (existingShipment.status || '').toLowerCase().includes('transit')) {
          status = 'RTO - In Transit';
        } else {
          status = existingShipment.status || 'RTO Initiated';
        }
        rawStatus = existingShipment.raw_status || 'RETURNED_TO_ORIGIN';
      } else if (isShipmentDelivered) {
        status = 'Delivered';
        rawStatus = existingShipment.raw_status || 'DELIVERED';
      } else if (existingShipment?.status) {
        status = existingShipment.status;
        rawStatus = existingShipment.raw_status || existingShipment.status;
      } else if (isDispatched && (extra.delhivery_remarks || extra.delhivery_current_status)) {
        const extraRem = extra.delhivery_remarks || '';
        const extraCs = extra.delhivery_current_status || '';
        const resolved = resolveTrackingStatus(extraCs || 'In Transit', true, extraRem);
        status = resolved;
        rawStatus = extraCs || resolved;
      } else if (isSourceFulfilled) {
        status = 'Fulfilled';
        rawStatus = 'Fulfilled';
      } else if (isDispatched) {
        status = 'Awaiting Tracking Update';
        rawStatus = 'Awaiting Tracking Update';
      }

      const stage = isConfirmedCancelled
        ? 'order_data'
        : (isShipmentRto
            ? 'tracking'
            : (isShipmentDelivered
                ? 'fulfilled'
                : (status === 'In Transit' || status === 'Out for Delivery' || hasShipment || (isDispatched && extra.awb_number)
                    ? 'tracking'
                    : (isSourceFulfilled ? 'fulfilled' : undefined))));

      const cancellationStatus = isConfirmedCancelled 
        ? 'Completed' 
        : (isPendingCancellation ? 'Requested' : undefined);

      return {
        order_id: so.order_id,
        customer_name: so.customer_name,
        phone: so.phone,
        address: extra.address || (existingShipment?.address) || '',
        city: so.city,
        state: so.state,
        pincode: so.pincode,
        order_formatted: extra.order_formatted,
        product_name: extra.product_name,
        price: Number(so.order_total) || 0,
        payment_mode: so.payment_mode,
        order_date: so.order_date,
        fulfillment_status: fStatus,
        financial_status: extra.financial_status,
        awb_number: existingShipment?.awb_number || extra.awb_number,
        courier: existingShipment?.courier || extra.courier,
        stage,
        status,
        rawStatus,
        raw_status: rawStatus,
        sourceStatus: existingShipment?.status,
        lastLocation: existingShipment?.last_location,
        last_location: existingShipment?.last_location,
        dispatch_date: existingShipment?.dispatch_date || (isDispatched ? so.dispatch_date : undefined),
        estimated_delivery_date: existingShipment?.estimated_delivery_date || extra.estimated_delivery_date,
        delivered_date: existingShipment?.delivered_date || extra.delivered_date,
        fulfilled_date: extra.fulfilled_date || (isSourceFulfilled ? so.order_date : undefined),
        batchId: so.upload_id,
        cancellationStatus,
        cancellationReason: cData.reason || (isConfirmedCancelled ? 'Cancelled in source export' : undefined),
        cancellationNotes: cData.notes || extra.cancellation_notes,
        cancellationRequestedAt: cData.requested_at || cData.cancelled_at || so.updated_at,
        cancellationRequestedBy: cData.requested_by || 'Sales',
        cancellationConfirmedAt: cData.confirmed_at || cData.cancelled_at,
        cancellationConfirmedBy: cData.confirmed_by || 'Source System',
        cancellationDate: cData.cancelled_at || cData.confirmed_at || so.updated_at,
        previousShipmentStatus: cData.previous_shipment_status || (hasShipment ? 'Dispatched' : 'Not manifested'),
        cancellation: cData,
        remarks: existingShipment?.remarks || extra.delhivery_remarks || extra.cancellation_notes,
        lastEvent: existingShipment?.remarks || extra.delhivery_remarks || undefined,
        lastLocation: existingShipment?.last_location || extra.delhivery_origin_center || undefined
      };
    });

    const transformed = transformedSales;

    const syncRes = await syncSalesUploadToLogistics(transformed);
    await healLogisticsTrackingStatuses();
    const completedAt = Date.now();
    lastSyncTimestamp = completedAt;
    writePersistedLastSyncTimestamp(completedAt);
    return syncRes;
    } catch (err) {
      console.warn('syncSalesOrdersFromSupabase warning:', err);
      return createEmptySyncResult();
    } finally {
      isSyncInProgress = false;
      syncPromise = null;
      releaseCrossTabSyncLock(ownerId);
    }
  })();

  return syncPromise;
};

/**
 * Automatically inspects and reconciles existing Dexie shipment records whose status was
 * incorrectly assigned 'Awaiting Tracking Update' or 'Pending' despite containing valid courier events
 * (such as 'Vehicle Departed', 'Arrived at Destination Hub', 'SHIPPED', etc.) in remarks or rawStatus.
 */
export const healLogisticsTrackingStatuses = async (): Promise<number> => {
  try {
    const orders = await db.logistics_orders.toArray();
    const toUpdate: LogisticsOrder[] = [];

    for (const ord of orders) {
      if (!ord.id || ord.stage === 'trash' || ord.status === 'Deleted' || ord.status === 'Cancelled') continue;
      if (!ord.awbNumber || ord.awbNumber.trim().length === 0) continue;

      const rem = (ord.remarks || ord.lastEvent || (ord as any).delhivery_remarks || '').trim();
      const raw = ((ord as any).rawStatus || ord.status || '').trim();
      const curStatus = (ord.status || '').trim();

      // Check if this record has a valid tracking event but is marked as Awaiting Tracking Update or Not Tracked
      const isStuckStatus = curStatus === 'Awaiting Tracking Update' || 
                            curStatus === 'Not Tracked' || 
                            curStatus === 'Pending' ||
                            curStatus === 'Info Received';

      if (isStuckStatus && (rem.length > 0 || raw.toUpperCase() === 'SHIPPED')) {
        const resolved = resolveTrackingStatus(raw, true, rem);
        if (resolved !== curStatus) {
          toUpdate.push({
            ...ord,
            status: resolved,
            stage: resolved === 'Delivered' ? 'fulfilled' : 'tracking',
            remarks: rem || ord.remarks,
            lastEvent: rem || ord.lastEvent || resolved
          });
        }
      }
    }

    if (toUpdate.length > 0) {
      const CHUNK = 300;
      for (let i = 0; i < toUpdate.length; i += CHUNK) {
        await db.logistics_orders.bulkPut(toUpdate.slice(i, i + CHUNK));
      }
      console.log(`[LOGISTICS HEALING] Reconciled ${toUpdate.length} shipment statuses with valid courier events.`);
    }

    return toUpdate.length;
  } catch (err) {
    console.warn('healLogisticsTrackingStatuses error:', err);
    return 0;
  }
};

/**
 * Deletes or marks as tombstone an order in the Logistics Dexie database by canonical order ID.
 * Excludes it from all operational views (Active, Fulfilled, Pending, Prepare Dispatch, Dispatched, Tracking, Analytics).
 * If the order was already dispatched, retains shipment audit history while removing it from operational lists.
 */
export const deleteLogisticsOrderByOrderId = async (
  orderId: string,
  reason = 'Deleted from Sales'
): Promise<{ success: boolean; count: number; wasDispatched: boolean }> => {
  const cleanId = cleanOrderId(orderId);
  const variants = getCustomerOrderIdentifierVariants(orderId);
  const variantLowerSet = new Set(variants.map(v => v.toLowerCase()));
  const baseId = extractCustomerOrderBaseId(orderId).toLowerCase();
  if (baseId) variantLowerSet.add(baseId);

  let wasDispatched = false;
  let count = 0;

  await db.transaction('rw', db.logistics_orders, async () => {
    const all = await db.logistics_orders.toArray();
    const matches = all.filter(o => {
      if (!o.orderId) return false;
      if (areCustomerOrdersMatching(o.orderId, orderId)) return true;
      const c = cleanOrderId(o.orderId).toLowerCase();
      const b = extractCustomerOrderBaseId(o.orderId).toLowerCase();
      return variantLowerSet.has(c) || (b && variantLowerSet.has(b));
    });

    for (const m of matches) {
      if (!m.id) continue;
      count++;
      if (m.stage === 'dispatched' || m.stage === 'tracking' || !!m.awbNumber) {
        wasDispatched = true;
      }

      // Transition to stage: 'trash' (tombstone) so it immediately leaves operational views and Analytics
      await db.logistics_orders.update(m.id, {
        stage: 'trash',
        status: 'Deleted',
        deletedAt: new Date().toISOString(),
        trashReason: reason,
        remarks: `Order deleted from Sales (${new Date().toLocaleDateString('en-IN')})`
      });
    }

    if (matches.length === 0) {
      await db.logistics_orders.add({
        orderId: cleanId,
        customerName: 'Deleted Order',
        stage: 'trash',
        status: 'Deleted',
        deletedAt: new Date().toISOString(),
        trashReason: reason,
        remarks: `Order deleted from Sales (${new Date().toLocaleDateString('en-IN')})`
      } as any);
      count = 1;
    }
  });

  // Synchronize to Supabase customer_tracking_shipments across all variants
  try {
    for (const v of variants) {
      await supabase
        .from('customer_tracking_shipments')
        .update({
          status: 'Order Deleted',
          raw_status: 'DELETED',
          remarks: `Deleted from Sales (${new Date().toLocaleDateString('en-IN')})`,
          updated_at: new Date().toISOString()
        })
        .or(`order_id.eq.${v},display_order_id.eq.${v}`);
    }
  } catch (e) {
    console.warn('customer_tracking_shipments update note:', e);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('velmora:sales_order_deleted', {
      detail: { orderId: cleanId, variants, wasDispatched, timestamp: Date.now() }
    }));
  }

  return { success: true, count, wasDispatched };
};

/**
 * Deletes or trashes all orders in Logistics associated with an upload batch ID.
 */
export const deleteLogisticsOrdersByBatchId = async (
  batchId: string,
  orderIds: string[] = []
): Promise<{ success: boolean; count: number }> => {
  let count = 0;
  const allVariants = new Set<string>();
  orderIds.forEach(id => {
    getCustomerOrderIdentifierVariants(id).forEach(v => allVariants.add(v.toLowerCase()));
    const base = extractCustomerOrderBaseId(id).toLowerCase();
    if (base) allVariants.add(base);
  });

  await db.transaction('rw', db.logistics_orders, async () => {
    const all = await db.logistics_orders.toArray();
    const matches = all.filter(o => {
      if (batchId && o.batchId === batchId) return true;
      if (allVariants.size > 0 && o.orderId) {
        const c = cleanOrderId(o.orderId).toLowerCase();
        const b = extractCustomerOrderBaseId(o.orderId).toLowerCase();
        return allVariants.has(c) || (b && allVariants.has(b));
      }
      return false;
    });

    for (const m of matches) {
      if (!m.id) continue;
      count++;
      await db.logistics_orders.update(m.id, {
        stage: 'trash',
        status: 'Deleted',
        deletedAt: new Date().toISOString(),
        trashReason: `Upload batch ${batchId} deleted from Sales`
      });
    }
  });

  // Synchronize to Supabase customer_tracking_shipments for batch
  try {
    if (batchId) {
      await supabase
        .from('customer_tracking_shipments')
        .update({
          status: 'Order Deleted',
          raw_status: 'DELETED',
          remarks: `Batch ${batchId} deleted from Sales`,
          updated_at: new Date().toISOString()
        })
        .eq('batch_id', batchId);
    }
  } catch (e) {
    console.warn('customer_tracking_shipments batch soft-delete note:', e);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('velmora:sales_batch_deleted', {
      detail: { batchId, timestamp: Date.now() }
    }));
  }

  return { success: true, count };
};

/**
 * Fetches Shopify website orders from Supabase (read-only query)
 */
export const fetchShopifyOrders = async (limit = 150): Promise<UnifiedLogisticsOrder[]> => {
  try {
    const { data, error } = await supabase
      .from('sales_orders')
      .select('id, order_id, customer_name, phone, state, city, pincode, order_total, payment_mode, order_status, dispatch_status, order_date, channel')
      .order('order_date', { ascending: false })
      .limit(limit);

    if (error || !data) {
      console.warn('Error fetching Shopify sales_orders:', error);
      return [];
    }

    return data.map(so => {
      const cleanedId = cleanOrderId(so.order_id);
      const normalizedPhone = normalizePhoneNumber(so.phone);
      const customerKey = normalizedPhone || `shopify_${cleanedId || so.id}`;
      const { status, workflowStage } = mapToUnifiedWorkflowStage(
        so.dispatch_status || so.order_status,
        'order_data',
        null,
        true
      );

      return {
        id: `shopify_${so.id}`,
        supabaseId: so.id,
        orderId: cleanedId,
        displayOrderId: `#${cleanedId}`,
        source: 'shopify',
        customerKey,
        customerName: so.customer_name || 'Website Customer',
        phoneNumber: normalizedPhone || so.phone || '',
        rawPhoneNumber: so.phone,
        address: '',
        city: so.city || '',
        state: so.state || '',
        pincode: so.pincode || '',
        orderDate: so.order_date || '',
        orderDateDisplay: so.order_date || '',
        orderType: so.payment_mode || 'Prepaid',
        amount: Number(so.order_total) || 0,
        products: 'Website Order Items',
        stage: 'order_data',
        workflowStage,
        status,
        rawStatus: so.dispatch_status || so.order_status
      };
    });
  } catch (err) {
    console.error('fetchShopifyOrders exception:', err);
    return [];
  }
};
