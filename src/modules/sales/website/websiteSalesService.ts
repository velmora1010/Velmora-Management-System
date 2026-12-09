import { supabase } from '../../../lib/supabase';
import db from '../../../lib/db';
import type { 
  WebsiteUploadBatch, 
  WebsiteRawOrderRow, 
  WebsiteConsolidatedOrder, 
  WebsiteOrderItem,
  WebsiteSalesFilterState,
  PriceInterpretationMode,
  ColumnMapping,
  GetOrdersPaginatedParams,
  ShipmentStatusCounts,
  PaginatedOrdersResult,
  WebsiteFullOrderDetails,
  OrderCancellationData
} from './types';
import { getCustomerOrderIdentifierVariants, areCustomerOrdersMatching, extractCustomerOrderBaseId } from '../../../utils/orderIdUtils';
import { normalizeShopifyFulfillmentStatus } from '../../../utils/logisticsOrderUtils';
import { 
  syncSalesUploadToLogistics,
  deleteLogisticsOrderByOrderId,
  deleteLogisticsOrdersByBatchId,
  cleanOrderId
} from '../../../services/unifiedLogisticsService';
import { 
  parseFileToRawRows, 
  detectColumnMapping, 
  consolidateRawRows,
  getTodayInBusinessTimezone,
  formatSalesDateShort,
  normalizeLocationKey,
  orderMatchesLocationFilter,
  resolveCanonicalLocation,
  normalizeOrderId,
  normalizeCustomerName,
  normalizePhoneDigits
} from './websiteSalesUtils';

const UPLOADS_KEY = 'website_sales_upload_batches';
const RAW_ROWS_KEY = 'website_sales_raw_order_rows';
const ORDERS_KEY = 'website_sales_consolidated_orders';

// In-memory cache and request deduplication for high-performance navigation
interface ConsolidatedOrdersCacheEntry {
  timestamp: number;
  data: WebsiteConsolidatedOrder[];
}

const consolidatedOrdersCache = new Map<string, ConsolidatedOrdersCacheEntry>();
const inFlightOrderPromises = new Map<string, Promise<WebsiteConsolidatedOrder[]>>();
let trackingShipmentsCache: { timestamp: number; map: Map<string, any>; awbMap: Map<string, any> } | null = null;
let uploadBatchesCache: { timestamp: number; data: WebsiteUploadBatch[] } | null = null;

export class WebsiteSalesService {
  // Clear all in-memory caches on mutations
  clearCache(): void {
    consolidatedOrdersCache.clear();
    inFlightOrderPromises.clear();
    trackingShipmentsCache = null;
    uploadBatchesCache = null;
  }
  private isMigrated = false;

  constructor() {
    this.checkAndMigrateLocalStorage();
  }

  // One-time migration of existing localStorage data to Supabase 4-table structure
  async checkAndMigrateLocalStorage(): Promise<void> {
    if (this.isMigrated) return;
    this.isMigrated = true;

    try {
      // Fast-path: skip Supabase HEAD count check when all three legacy localStorage keys are empty
      if (typeof localStorage === 'undefined') return;
      const localBatchesStr = localStorage.getItem(UPLOADS_KEY);
      const localRawStr = localStorage.getItem(RAW_ROWS_KEY);
      const localOrdersStr = localStorage.getItem(ORDERS_KEY);

      if (!localBatchesStr && !localRawStr && !localOrdersStr) return;

      // Check if sales_orders already has data in Supabase
      const { count, error } = await supabase
        .from('sales_orders')
        .select('id', { count: 'exact', head: true })
        .eq('channel', 'WEBSITE');

      if (!error && count && count > 0) {
        // Supabase already has data, clear stale local business data to prevent confusion
        localStorage.removeItem(UPLOADS_KEY);
        localStorage.removeItem(RAW_ROWS_KEY);
        localStorage.removeItem(ORDERS_KEY);
        return;
      }

      const localBatches: WebsiteUploadBatch[] = localBatchesStr ? JSON.parse(localBatchesStr) : [];
      const localRaw: WebsiteRawOrderRow[] = localRawStr ? JSON.parse(localRawStr) : [];
      const localOrders: WebsiteConsolidatedOrder[] = localOrdersStr ? JSON.parse(localOrdersStr) : [];

      if (localBatches.length === 0 && localOrders.length === 0) return;

      console.log(`[Migration] Found ${localBatches.length} batches and ${localOrders.length} orders in localStorage. Migrating to Supabase...`);

      for (const batch of localBatches) {
        const batchRaw = localRaw.filter(r => r.upload_batch_id === batch.id);
        const batchOrders = localOrders.filter(o => o.upload_batch_id === batch.id);
        if (batchOrders.length > 0) {
          await this.saveUploadRecords(batch, batchRaw, batchOrders);
        }
      }

      // Clear localStorage keys after successful migration
      localStorage.removeItem(UPLOADS_KEY);
      localStorage.removeItem(RAW_ROWS_KEY);
      localStorage.removeItem(ORDERS_KEY);
      console.log('[Migration] Successfully migrated local Website Sales data to Supabase!');
    } catch (e) {
      console.warn('[Migration Warning] Error migrating local data to Supabase:', e);
    }
  }

  // Parse uploaded spreadsheet file, perform consolidation, and persist records
  async processAndUploadFile(
    file: File,
    uploadedBy: string = 'Current User',
    priceMode: PriceInterpretationMode = 'Order Total',
    customMapping?: ColumnMapping
  ): Promise<{ 
    batch: WebsiteUploadBatch; 
    consolidatedOrders: WebsiteConsolidatedOrder[];
    metrics: {
      sourceRowsProcessed: number;
      totalUniqueOrders: number;
      newOrdersCount: number;
      updatedOrdersCount: number;
      itemsCount: number;
      logisticsActiveCount: number;
      logisticsFulfilledCount: number;
      logisticsPendingCount: number;
      logisticsPreservedCount: number;
    };
  }> {
    const { headers, rows: rawJsonRows } = await parseFileToRawRows(file);
    const mapping = customMapping || detectColumnMapping(headers);

    const batchId = crypto.randomUUID();
    const {
      consolidatedOrders,
      rawRowsProcessed,
      validRowCount,
      invalidRowCount,
      duplicateOrderCount,
      detectedOrderDates
    } = consolidateRawRows(rawJsonRows, mapping, priceMode, batchId);

    const mainOrderDate = detectedOrderDates.length > 0 ? detectedOrderDates[0] : getTodayInBusinessTimezone();
    const dateRangeStr = detectedOrderDates.length > 1
      ? `${formatSalesDateShort(detectedOrderDates[0])} – ${formatSalesDateShort(detectedOrderDates[detectedOrderDates.length - 1])}`
      : formatSalesDateShort(mainOrderDate);

    const batch: WebsiteUploadBatch = {
      id: batchId,
      file_name: file.name,
      uploaded_by: uploadedBy,
      uploaded_at: new Date().toISOString(),
      total_source_rows: rawJsonRows.length,
      total_unique_orders: consolidatedOrders.length,
      valid_rows: validRowCount,
      invalid_rows: invalidRowCount,
      duplicate_order_count: duplicateOrderCount,
      price_interpretation: priceMode,
      status: 'PROCESSING',
      column_mapping: mapping,
      order_date: mainOrderDate,
      order_date_range: dateRangeStr
    };

    // Save transactional records into public.sales_uploads, public.sales_raw_data, public.sales_orders, public.sales_order_items
    const metrics = await this.saveUploadRecords(batch, rawRowsProcessed, consolidatedOrders);

    // Automatically synchronize orders into Logistics Department (Dexie)
    const logisticsSync = await syncSalesUploadToLogistics(consolidatedOrders);

    batch.status = 'COMPLETED';
    this.clearCache();
    return { 
      batch, 
      consolidatedOrders,
      metrics: {
        sourceRowsProcessed: rawJsonRows.length,
        totalUniqueOrders: consolidatedOrders.length,
        newOrdersCount: metrics.newOrdersCount,
        updatedOrdersCount: metrics.updatedOrdersCount,
        itemsCount: metrics.itemsCount,
        logisticsActiveCount: logisticsSync.activeCount,
        logisticsFulfilledCount: logisticsSync.fulfilledCount,
        logisticsPendingCount: logisticsSync.pendingCount,
        logisticsPreservedCount: logisticsSync.preservedWorkflowCount
      }
    };
  }

  // Transactional Save into Supabase sales_uploads, sales_raw_data, sales_orders, sales_order_items
  private async saveUploadRecords(
    batch: WebsiteUploadBatch,
    rawRows: WebsiteRawOrderRow[],
    consolidatedOrders: WebsiteConsolidatedOrder[]
  ): Promise<{ newOrdersCount: number; updatedOrdersCount: number; itemsCount: number }> {
    const uploadId = batch.id;
    const fileExt = batch.file_name.split('.').pop()?.toLowerCase() || 'csv';
    const minDate = batch.order_date || getTodayInBusinessTimezone();
    const maxDate = batch.order_date || minDate;

    // STEP 1: Insert sales_uploads (status = 'PROCESSING')
    const uploadPayload = {
      id: uploadId,
      channel: 'WEBSITE',
      file_name: batch.file_name,
      file_type: fileExt,
      uploaded_at: batch.uploaded_at || new Date().toISOString(),
      uploaded_by: batch.uploaded_by || 'Current User',
      order_date_from: minDate,
      order_date_to: maxDate,
      source_rows: batch.total_source_rows || rawRows.length,
      unique_orders: batch.total_unique_orders || consolidatedOrders.length,
      duplicates_merged: batch.duplicate_order_count || 0,
      status: 'PROCESSING'
    };

    const { error: uploadErr } = await supabase
      .from('sales_uploads')
      .insert([uploadPayload]);

    if (uploadErr) {
      console.error('[Supabase Error] Table: sales_uploads, Op: INSERT, Code:', uploadErr.code, 'Message:', uploadErr.message, 'Details:', uploadErr.details);
      throw new Error(`Failed to insert upload record: ${uploadErr.message}`);
    }

    try {
      // STEP 2: Insert raw spreadsheet rows into sales_raw_data
      if (rawRows && rawRows.length > 0) {
        const rawPayloads = rawRows.map(r => ({
          upload_id: uploadId,
          row_number: r.row_number,
          order_id: r.order_id || null,
          raw_data: r.raw_data || r
        }));

        for (let i = 0; i < rawPayloads.length; i += 500) {
          const chunk = rawPayloads.slice(i, i + 500);
          const { error: rawErr } = await supabase.from('sales_raw_data').insert(chunk);
          if (rawErr) {
            console.error('[Supabase Error] Table: sales_raw_data, Op: INSERT, Code:', rawErr.code, 'Message:', rawErr.message, 'Details:', rawErr.details);
            throw new Error(`Failed to insert raw data: ${rawErr.message}`);
          }
        }
      }

      // STEP 3: PRE-FETCH EXISTING ORDERS FROM `sales_orders` TO PRESERVE STABLE PRIMARY KEY UUIDs
      let newOrdersCount = 0;
      let updatedOrdersCount = 0;
      let itemsCount = 0;

      if (consolidatedOrders && consolidatedOrders.length > 0) {
        const orderIdsInUpload = consolidatedOrders.map(o => o.order_id);
        const existingOrdersMap = new Map<string, { id: string; order_id: string; order_status?: string; extra_data?: any }>();

        for (let i = 0; i < orderIdsInUpload.length; i += 500) {
          const chunkOrderIds = orderIdsInUpload.slice(i, i + 500);
          const { data: existingRows, error: fetchErr } = await supabase
            .from('sales_orders')
            .select('id, order_id, order_status, extra_data')
            .eq('channel', 'WEBSITE')
            .in('order_id', chunkOrderIds);

          if (!fetchErr && existingRows) {
            existingRows.forEach(row => {
              existingOrdersMap.set(row.order_id, row);
            });
          }
        }

        const orderIdToUuid = new Map<string, string>();
        const orderPayloads: any[] = [];

        consolidatedOrders.forEach(o => {
          const existingRecord = existingOrdersMap.get(o.order_id);
          if (existingRecord && (existingRecord.order_status === 'DELETED' || existingRecord.extra_data?.is_deleted)) {
            // STRICT TOMBSTONE: Do not resurrect deleted orders from stale CSV uploads!
            return;
          }

          let orderUuid: string;

          if (existingRecord) {
            // PRESERVE STABLE INTERNAL DATABASE PRIMARY KEY UUID
            orderUuid = existingRecord.id;
            updatedOrdersCount++;
          } else {
            // NEW ORDER GENERATES NEW STABLE UUID
            orderUuid = o.id || crypto.randomUUID();
            newOrdersCount++;
          }

          orderIdToUuid.set(o.order_id, orderUuid);

          const fStatus = (o.fulfillment_status || '').toLowerCase().trim();
          const isIncomingCancelled = o.order_status === 'CANCELLED' || Boolean(o.cancellation) || fStatus === 'cancelled';
          const isExistingCancelled = existingRecord?.order_status === 'CANCELLED' || Boolean(existingRecord?.extra_data?.cancellation);
          const isCancelled = isIncomingCancelled || isExistingCancelled;

          const normFulfillment = normalizeShopifyFulfillmentStatus(o.fulfillment_status);
          const existingFulfillment = existingRecord?.extra_data?.fulfillment_status;

          const isFulfilled = !isCancelled && (
            normFulfillment === 'Fulfilled' || 
            fStatus === 'fulfilled' || 
            fStatus === 'shipped' || 
            fStatus === 'delivered' ||
            (existingRecord?.order_status === 'FULFILLED' && !normFulfillment)
          );
          const isPartiallyFulfilled = !isCancelled && !isFulfilled && (
            normFulfillment === 'Partially Fulfilled' || 
            fStatus === 'partial' || 
            fStatus === 'partially fulfilled'
          );

          // Resolve canonical fulfillment status safely:
          let finalFulfillmentStatus: string;
          if (isCancelled) {
            finalFulfillmentStatus = 'Cancelled';
          } else if (normFulfillment) {
            finalFulfillmentStatus = normFulfillment;
          } else if (existingFulfillment) {
            finalFulfillmentStatus = normalizeShopifyFulfillmentStatus(existingFulfillment) || existingFulfillment;
            console.warn(`[Fulfillment Warning] Order ${o.order_id} had missing/unrecognized fulfillment status in upload; preserved existing: ${finalFulfillmentStatus}`);
          } else {
            finalFulfillmentStatus = isFulfilled ? 'Fulfilled' : 'Unfulfilled';
          }

          let cancellationData = existingRecord?.extra_data?.cancellation || o.cancellation;
          if (isCancelled && !cancellationData) {
            cancellationData = {
              status: 'CANCELLED',
              reason: 'Source upload cancellation',
              cancelled_at: new Date().toISOString(),
              requested_at: new Date().toISOString(),
              requested_by: 'Source Upload',
              confirmed_at: new Date().toISOString(),
              confirmed_by: 'Source System',
              logistics_action: 'CONFIRMED',
              previous_fulfillment_status: fStatus && fStatus !== 'cancelled' ? fStatus : 'Unfulfilled'
            };
          }

          const finalOrderStatus = isCancelled 
            ? 'CANCELLED' 
            : (isFulfilled ? 'FULFILLED' : (isPartiallyFulfilled ? 'PARTIAL_FULFILLED' : 'CONFIRMED'));

          const finalDispatchStatus = isCancelled
            ? 'CANCELLED'
            : (isFulfilled ? 'DELIVERED' : (existingRecord?.dispatch_status || 'UNFULFILLED'));

          orderPayloads.push({
            id: orderUuid,
            upload_id: uploadId,
            channel: 'WEBSITE',
            order_id: o.order_id,
            order_date: o.order_date || getTodayInBusinessTimezone(),
            customer_name: o.customer_name || 'N/A',
            phone: o.phone || '',
            state: o.state || 'Unspecified',
            city: o.city || 'Unspecified',
            pincode: o.pincode || '',
            offer: o.offer || 'No Offer',
            order_type: o.items && o.items.length > 1 ? 'Multi Product Order' : 'Single Product Order',
            total_quantity: o.total_quantity || 1,
            order_total: Number(o.price) || 0,
            payment_mode: o.payment_mode || 'UNKNOWN',
            source_payment_method: o.source_payment_method || o.source_payment_mode || 'Unknown',
            advance_paid: Number(o.advance_paid) || 0,
            remaining_cod: o.payment_mode === 'PREPAID' ? 0 : Number(o.remaining_payable ?? o.price),
            order_status: finalOrderStatus,
            dispatch_status: finalDispatchStatus,
            dispatch_date: isFulfilled ? (o.order_date || getTodayInBusinessTimezone()) : null,
            extra_data: {
              ...(existingRecord?.extra_data || {}),
              address: o.address || existingRecord?.extra_data?.address || '',
              order_formatted: o.order_formatted || existingRecord?.extra_data?.order_formatted || '',
              product_name: o.product_name || existingRecord?.extra_data?.product_name || '',
              original_order_date: o.original_order_date || existingRecord?.extra_data?.original_order_date || '',
              payment_classification_reason: o.payment_classification_reason || existingRecord?.extra_data?.payment_classification_reason || '',
              data_conflict: o.data_conflict || false,
              conflict_details: o.conflict_details || '',
              fulfillment_status: finalFulfillmentStatus,
              financial_status: o.financial_status || existingRecord?.extra_data?.financial_status || (o.payment_mode === 'PREPAID' ? 'paid' : 'pending'),
              awb_number: o.awb_number || existingRecord?.extra_data?.awb_number || '',
              courier: o.courier || existingRecord?.extra_data?.courier || '',
              fulfilled_date: o.fulfilled_date || (isFulfilled ? o.order_date : ''),
              ...(cancellationData ? { cancellation: cancellationData } : {})
            }
          });
        });

        // STEP 4: Upsert parent sales_orders without changing sales_orders.id
        for (let i = 0; i < orderPayloads.length; i += 500) {
          const chunk = orderPayloads.slice(i, i + 500);
          const { error: orderErr } = await supabase
            .from('sales_orders')
            .upsert(chunk, { onConflict: 'channel,order_id' });

          if (orderErr) {
            console.error('[Supabase Error] Table: sales_orders, Op: UPSERT, Code:', orderErr.code, 'Message:', orderErr.message, 'Details:', orderErr.details);
            throw new Error(`Failed to upsert sales orders: ${orderErr.message}`);
          }
        }

        // STEP 5: Prepare child line item payloads
        const itemPayloads: any[] = [];
        consolidatedOrders.forEach(o => {
          if (!orderIdToUuid.has(o.order_id)) {
            // Skipped deleted order
            return;
          }
          const salesOrderId = orderIdToUuid.get(o.order_id) || o.id;
          if (o.items && o.items.length > 0) {
            o.items.forEach(it => {
              const unitPrice = it.quantity > 0 ? Math.round((Number(o.price) || 0) / (o.total_quantity || 1)) : 0;
              itemPayloads.push({
                id: it.id || crypto.randomUUID(),
                sales_order_id: salesOrderId,
                product_code: it.product_code || it.product_name,
                product_name: it.product_name,
                quantity: it.quantity,
                unit_price: unitPrice,
                line_total: unitPrice * it.quantity,
                item_data: {}
              });
            });
          } else if (o.product_name) {
            itemPayloads.push({
              id: crypto.randomUUID(),
              sales_order_id: salesOrderId,
              product_code: o.product_name,
              product_name: o.product_name,
              quantity: o.total_quantity || 1,
              unit_price: Number(o.price) || 0,
              line_total: Number(o.price) || 0,
              item_data: {}
            });
          }
        });

        itemsCount = itemPayloads.length;

        // STEP 6: Safely synchronize child items (sales_order_items)
        if (itemPayloads.length > 0) {
          const salesOrderIds = Array.from(orderIdToUuid.values());
          for (let i = 0; i < salesOrderIds.length; i += 500) {
            const chunkIds = salesOrderIds.slice(i, i + 500);
            await supabase.from('sales_order_items').delete().in('sales_order_id', chunkIds);
          }

          for (let i = 0; i < itemPayloads.length; i += 500) {
            const chunk = itemPayloads.slice(i, i + 500);
            const { error: itemErr } = await supabase.from('sales_order_items').insert(chunk);
            if (itemErr) {
              console.error('[Supabase Error] Table: sales_order_items, Op: INSERT, Code:', itemErr.code, 'Message:', itemErr.message, 'Details:', itemErr.details);
              throw new Error(`Failed to insert sales order items: ${itemErr.message}`);
            }
          }
        }
      }

      // STEP 7: Update status = 'COMPLETED'
      const { error: completeErr } = await supabase
        .from('sales_uploads')
        .update({ status: 'COMPLETED' })
        .eq('id', uploadId);

      if (completeErr) {
        console.error('[Supabase Error] Table: sales_uploads, Op: UPDATE, Code:', completeErr.code, 'Message:', completeErr.message, 'Details:', completeErr.details);
      }

      return {
        newOrdersCount,
        updatedOrdersCount,
        itemsCount
      };
    } catch (err: any) {
      // Mark sales_uploads status as FAILED if processing crashed
      await supabase
        .from('sales_uploads')
        .update({ status: 'FAILED' })
        .eq('id', uploadId);

      console.error('[Supabase Transaction Failed]', err);
      throw err;
    }
  }

  /**
   * Helper function to execute paginated/batched Supabase queries to bypass PostgREST 1000-row limit.
   */
  private async fetchAllPages<T>(
    buildQuery: (start: number, end: number) => any,
    pageSize = 1000
  ): Promise<T[]> {
    let allRows: T[] = [];
    let page = 0;
    let hasMore = true;

    while (hasMore) {
      const rangeStart = page * pageSize;
      const rangeEnd = rangeStart + pageSize - 1;

      const query = buildQuery(rangeStart, rangeEnd);
      const { data, error } = await query;

      if (error) {
        console.error('[Supabase Error] Batched query execution failed:', error);
        throw new Error(error.message || 'Database fetch failed');
      }

      const rows = (data || []) as T[];
      allRows = allRows.concat(rows);

      if (rows.length < pageSize) {
        hasMore = false;
      } else {
        page++;
      }
    }

    return allRows;
  }

  // STEP 9: Get Upload Batches from sales_uploads
  async getUploadBatches(forceRefresh = false): Promise<WebsiteUploadBatch[]> {
    await this.checkAndMigrateLocalStorage();

    const now = Date.now();
    if (!forceRefresh && uploadBatchesCache && now - uploadBatchesCache.timestamp < 30_000) {
      return uploadBatchesCache.data;
    }

    const data = await this.fetchAllPages<any>((start, end) =>
      supabase
        .from('sales_uploads')
        .select('*')
        .eq('channel', 'WEBSITE')
        .order('uploaded_at', { ascending: false })
        .order('id', { ascending: true })
        .range(start, end)
    );

    const batches = (data || []).map(b => {
      const minDate = b.order_date_from || getTodayInBusinessTimezone();
      const maxDate = b.order_date_to || minDate;
      const dateRangeStr = minDate === maxDate
        ? formatSalesDateShort(minDate)
        : `${formatSalesDateShort(minDate)} – ${formatSalesDateShort(maxDate)}`;

      return {
        id: b.id,
        file_name: b.file_name,
        uploaded_by: b.uploaded_by || 'Unknown',
        uploaded_at: b.uploaded_at,
        total_source_rows: b.source_rows || 0,
        total_unique_orders: b.unique_orders || 0,
        valid_rows: b.source_rows || 0,
        invalid_rows: 0,
        duplicate_order_count: b.duplicates_merged || 0,
        price_interpretation: 'Order Total',
        status: b.status || 'COMPLETED',
        order_date: minDate,
        order_date_range: dateRangeStr
      };
    });

    uploadBatchesCache = { timestamp: now, data: batches };
    return batches;
  }

  // STEP 10: Get Raw Order Rows from sales_raw_data
  async getRawOrderRows(batchId?: string): Promise<WebsiteRawOrderRow[]> {
    await this.checkAndMigrateLocalStorage();

    const data = await this.fetchAllPages<any>((start, end) => {
      let query = supabase
        .from('sales_raw_data')
        .select('*')
        .order('row_number', { ascending: true })
        .order('id', { ascending: true });
      if (batchId) {
        query = query.eq('upload_id', batchId);
      }
      return query.range(start, end);
    });

    return (data || []).map(r => ({
      id: r.id,
      upload_batch_id: r.upload_id,
      row_number: r.row_number,
      raw_data: r.raw_data || {},
      order_id: r.order_id || r.raw_data?.['Order ID'] || r.raw_data?.['Order #'] || '',
      validation_status: 'VALID'
    }));
  }

  // STEP 11, 12, 13: Fetch Consolidated Orders & Items from sales_orders and sales_order_items
  private async fetchConsolidatedOrdersFromDb(filters?: { startDate?: string; endDate?: string; selectedDate?: string; batchId?: string }): Promise<WebsiteConsolidatedOrder[]> {
    await this.checkAndMigrateLocalStorage();

    // Direct foreign-key embedding of items eliminates dozens of sequential N+1 round trips!
    const orderRows = await this.fetchAllPages<any>((start, end) => {
      let query = supabase
        .from('sales_orders')
        .select('*, items:sales_order_items(id, sales_order_id, product_name, product_code, quantity, unit_price, line_total)')
        .eq('channel', 'WEBSITE')
        .order('order_date', { ascending: false })
        .order('id', { ascending: true });

      if (filters?.batchId) {
        query = query.eq('upload_id', filters.batchId);
      }
      if (filters?.startDate && filters?.endDate) {
        query = query.gte('order_date', filters.startDate).lte('order_date', filters.endDate);
      } else if (filters?.selectedDate) {
        query = query.eq('order_date', filters.selectedDate);
      }

      return query.range(start, end);
    });

    if (!orderRows || orderRows.length === 0) return [];

    // Attach live logistics tracking, courier, and RTO status from Supabase & Dexie
    const trackingMap = new Map<string, any>();
    const trackingAwbMap = new Map<string, any>();
    const logisticsMap = new Map<string, any>();
    try {
      const rawIds = orderRows.map(o => cleanOrderId(o.order_id)).filter(Boolean);

      // 1. Authoritative shipments from Supabase customer_tracking_shipments with 60-second in-memory TTL
      const now = Date.now();
      if (!trackingShipmentsCache || now - trackingShipmentsCache.timestamp > 60_000) {
        const shipRows = await this.fetchAllPages<any>((start, end) =>
          supabase
            .from('customer_tracking_shipments')
            .select('order_id, display_order_id, awb_number, courier, status, raw_status, dispatch_date, delivered_date, remarks, last_location')
            .order('id', { ascending: true })
            .range(start, end)
        );

        const newMap = new Map<string, any>();
        const newAwbMap = new Map<string, any>();
        (shipRows || []).forEach(s => {
          const cid1 = cleanOrderId(s.order_id).toLowerCase();
          const cid2 = cleanOrderId(s.display_order_id).toLowerCase();
          const awb = String(s.awb_number || '').trim();
          if (cid1) newMap.set(cid1, s);
          if (cid2) newMap.set(cid2, s);
          if (awb) newAwbMap.set(awb, s);
        });
        trackingShipmentsCache = { timestamp: now, map: newMap, awbMap: newAwbMap };
      }
      trackingShipmentsCache.map.forEach((val, key) => trackingMap.set(key, val));
      if (trackingShipmentsCache.awbMap) {
        trackingShipmentsCache.awbMap.forEach((val, key) => trackingAwbMap.set(key, val));
      }

      // 2. Fetch local Dexie db.logistics_orders as secondary/staging cache
      try {
        const dexieCount = await db.logistics_orders.count();
        if (dexieCount < 20000) {
          const allDexie = await db.logistics_orders.toArray();
          allDexie.forEach(rec => {
            const cid = cleanOrderId(rec.orderId).toLowerCase();
            if (cid) logisticsMap.set(cid, rec);
          });
        } else {
          for (let i = 0; i < rawIds.length; i += 1000) {
            const chunk = rawIds.slice(i, i + 1000);
            const dbRecs = await db.logistics_orders.where('orderId').anyOfIgnoreCase(chunk).toArray();
            dbRecs.forEach(rec => {
              const cid = cleanOrderId(rec.orderId).toLowerCase();
              if (cid) logisticsMap.set(cid, rec);
            });
          }
        }
      } catch (dexieErr) {
        console.warn('Dexie logistics tracking fetch fallback:', dexieErr);
      }
    } catch (e) {
      console.warn('Logistics tracking fetch fallback:', e);
    }

    const orders: WebsiteConsolidatedOrder[] = orderRows.map(o => {
      const cid = cleanOrderId(o.order_id).toLowerCase();
      const extra = o.extra_data || {};
      const orderAwb = String(extra.awb_number || o.awb_number || '').trim();
      const trackRec = trackingMap.get(cid) || (orderAwb ? trackingAwbMap.get(orderAwb) : null);
      const logRec = logisticsMap.get(cid);
      
      // Items embedded directly from PostgREST query
      const rawEmbeddedItems = Array.isArray(o.items) ? o.items : [];
      const items: WebsiteOrderItem[] = rawEmbeddedItems.map((it: any) => ({
        id: it.id,
        website_order_id: it.sales_order_id || o.id,
        product_name: it.product_name,
        product_code: it.product_code,
        quantity: Number(it.quantity) || 1,
        unit_price: it.unit_price != null ? Number(it.unit_price) : null,
        line_total: it.line_total != null ? Number(it.line_total) : null
      }));

      const productNames = items.length > 0
        ? Array.from(new Set(items.map(it => it.product_name))).join(', ')
        : extra.product_name || 'N/A';

      const orderFormatted = items.length > 0
        ? items.map(it => `${it.product_name} × ${it.quantity}`).join(' | ')
        : extra.order_formatted || `${productNames} × ${o.total_quantity || 1}`;

      const rawState = o.state || 'Unspecified';
      const rawCity = o.city || 'Unspecified';
      const rawPincode = o.pincode || '';
      const canonicalLoc = resolveCanonicalLocation(rawState, rawCity, rawPincode);

      // Authoritative terminal delivery verification:
      // Orders with verified delivery events must NEVER be marked deleted due to staging or local cache flags.
      const hasTerminalDelivery =
        (trackRec?.status && trackRec.status.toLowerCase().includes('deliv')) ||
        (trackRec?.raw_status && trackRec.raw_status.toLowerCase().includes('deliv')) ||
        (extra.delhivery_status_type && extra.delhivery_status_type.toLowerCase().includes('deliv')) ||
        (extra.delhivery_current_status && extra.delhivery_current_status.toLowerCase().includes('deliv')) ||
        (o.dispatch_status && o.dispatch_status.toUpperCase() === 'DELIVERED');

      // Authoritative source cancellation detection:
      // Orders that were cancelled in Shopify / source system must retain their business status
      // and must NEVER be overridden as "Deleted Orders" due to subsequent sales batch deletion or Dexie trash.
      const isCancelledInSource =
        o.order_status === 'CANCELLED' ||
        Boolean(extra.cancellation && (extra.cancellation.status === 'CANCELLED' || String(extra.cancellation.status).toLowerCase() === 'cancelled')) ||
        (extra.fulfillment_status && extra.fulfillment_status.toLowerCase() === 'cancelled') ||
        (extra.financial_status && extra.financial_status.toLowerCase() === 'voided') ||
        Boolean(extra.cancellation_requested_at || extra.cancelled_at);

      // Genuinely deleted orders carry explicit tombstones in sales_orders or customer_tracking_shipments,
      // and must NOT be an order that already has a terminal delivery or source cancellation.
      const isExplicitlyDeleted = !hasTerminalDelivery && !isCancelledInSource && (
        o.order_status === 'DELETED' ||
        Boolean(extra.is_deleted || extra.tombstone) ||
        trackRec?.status === 'Order Deleted' ||
        trackRec?.raw_status === 'DELETED'
      );

      const isOrderDeleted = isExplicitlyDeleted || (
        !hasTerminalDelivery &&
        !isCancelledInSource &&
        logRec?.status === 'Deleted' &&
        Boolean(logRec?.isDeleted || logRec?.trashReason?.toLowerCase().includes('deleted from sales'))
      );

      const finalCourier = trackRec?.courier || logRec?.courier || extra.courier || extra.logistics_courier || o.courier || '';
      const finalAwb = trackRec?.awb_number || logRec?.awbNumber || extra.awb_number || o.awb_number || '';
      const isOrderRto = o.dispatch_status === 'RTO' || 
        (trackRec?.status && trackRec.status.includes('RTO')) || 
        (trackRec?.raw_status && (trackRec.raw_status.toLowerCase().includes('return to orgin') || trackRec.raw_status.toLowerCase().includes('return to origin') || trackRec.raw_status.toLowerCase().includes('rto'))) ||
        (extra.current_status && (extra.current_status.toLowerCase().includes('return to orgin') || extra.current_status.toLowerCase().includes('return to origin')));
      const finalShipmentStatus = isOrderDeleted
        ? 'Deleted'
        : (isOrderRto ? 'RTO' : (trackRec?.status || logRec?.status || (finalAwb ? 'Dispatched' : (o.dispatch_status === 'DELIVERED' ? 'Delivered' : (isCancelledInSource ? 'Cancelled' : 'Pending Manifest')))));
      const finalRawStatus = isOrderDeleted
        ? 'DELETED'
        : (isOrderRto ? (trackRec?.raw_status || extra.current_status || 'RTO') : (trackRec?.raw_status || logRec?.rawStatus || (logRec as any)?.raw_status || extra.delhivery_current_status || extra.current_status || extra.raw_status || (o.dispatch_status === 'DELIVERED' ? 'DELIVERED' : (isCancelledInSource ? 'CANCELLED' : ''))));

      return {
        id: o.id,
        order_id: o.order_id,
        customer_name: o.customer_name || 'N/A',
        address: extra.address || '',
        state: rawState,
        city: rawCity,
        pincode: rawPincode,
        canonicalState: canonicalLoc.stateName,
        canonicalStateKey: canonicalLoc.stateKey || normalizeLocationKey(canonicalLoc.stateName),
        canonicalCity: canonicalLoc.cityName,
        canonicalCityKey: canonicalLoc.cityKey || normalizeLocationKey(canonicalLoc.cityName),
        canonicalPincode: canonicalLoc.pincode || rawPincode,
        order_formatted: orderFormatted,
        product_name: productNames,
        total_quantity: Number(o.total_quantity) || 1,
        offer: o.offer || 'No Offer',
        price: Number(o.order_total) || 0,
        phone: o.phone || '',
        payment_mode: o.payment_mode || 'UNKNOWN',
        source_payment_mode: o.source_payment_method || 'Unknown',
        source_payment_method: o.source_payment_method || 'Unknown',
        advance_paid: Number(o.advance_paid) || 0,
        remaining_payable: Number(o.remaining_cod) || 0,
        payment_classification_reason: extra.payment_classification_reason || '',
        order_date: o.order_date,
        original_order_date: extra.original_order_date || o.order_date,
        upload_batch_id: o.upload_id,
        data_conflict: extra.data_conflict || false,
        conflict_details: extra.conflict_details || '',
        created_at: o.created_at,
        items,
        fulfillment_status: isOrderDeleted ? 'Deleted' : (extra.fulfillment_status || (isCancelledInSource ? 'cancelled' : (o.dispatch_status || o.order_status || 'unfulfilled'))),
        financial_status: extra.financial_status || '',
        awb_number: finalAwb,
        courier: finalCourier,
        shipment_status: finalShipmentStatus,
        raw_status: finalRawStatus,
        delhivery_remarks: trackRec?.remarks || extra.delhivery_remarks || '',
        extra_data: {
          ...extra,
          is_deleted: isOrderDeleted ? true : false,
          deleted_at: isOrderDeleted ? (extra.deleted_at || logRec?.deletedAt || trackRec?.updated_at || o.updated_at) : (isCancelledInSource ? undefined : extra.deleted_at),
          deletion_reason: isOrderDeleted ? (extra.deletion_reason || logRec?.trashReason || trackRec?.remarks || 'Order deleted') : (isCancelledInSource ? undefined : extra.deletion_reason),
          batch_removal_audit: (logRec?.trashReason?.toLowerCase().includes('deleted from sales') || extra.deletion_reason?.toLowerCase().includes('deleted from sales'))
            ? (logRec?.trashReason || extra.deletion_reason)
            : undefined
        },
        fulfilled_date: trackRec?.delivered_date || trackRec?.dispatch_date || extra.fulfilled_date || o.dispatch_date || '',
        order_status: isOrderDeleted ? 'DELETED' : (isCancelledInSource ? 'CANCELLED' : o.order_status),
        isDeleted: isOrderDeleted,
        cancellation: extra.cancellation || (isCancelledInSource ? {
          status: 'CANCELLED',
          reason: extra.cancellation_reason || 'Cancelled in source export (Shopify)',
          notes: extra.cancellation_notes,
          requested_by: extra.cancellation_requested_by || 'Source System',
          requested_at: extra.cancellation_requested_at || extra.cancelled_at || o.updated_at || o.created_at,
          confirmed_by: extra.cancellation_confirmed_by || 'Source System',
          confirmed_at: extra.cancellation_confirmed_at || extra.cancelled_at || o.updated_at || o.created_at,
          logistics_action: extra.logistics_action || 'CONFIRMED'
        } : undefined)
      };
    });

    return orders;
  }

  async getConsolidatedOrders(
    filters?: WebsiteSalesFilterState & { batchId?: string; selectedDate?: string; forceRefresh?: boolean }
  ): Promise<WebsiteConsolidatedOrder[]> {
    const cacheKey = `${filters?.startDate || ''}__${filters?.endDate || ''}__${filters?.selectedDate || ''}__${filters?.batchId || ''}`;
    const now = Date.now();

    let baseOrders: WebsiteConsolidatedOrder[];

    // 1. Check in-memory TTL cache (30 seconds)
    const cachedEntry = consolidatedOrdersCache.get(cacheKey);
    if (!filters?.forceRefresh && cachedEntry && now - cachedEntry.timestamp < 30_000) {
      baseOrders = cachedEntry.data;
    } else if (inFlightOrderPromises.has(cacheKey)) {
      // 2. Request deduplication: join in-flight promise if identical query is already fetching
      baseOrders = await inFlightOrderPromises.get(cacheKey)!;
    } else {
      // 3. Initiate query and share promise with simultaneous callers
      const fetchPromise = this.fetchConsolidatedOrdersFromDb({
        startDate: filters?.startDate,
        endDate: filters?.endDate,
        selectedDate: filters?.selectedDate,
        batchId: filters?.batchId
      });

      inFlightOrderPromises.set(cacheKey, fetchPromise);
      try {
        baseOrders = await fetchPromise;
        consolidatedOrdersCache.set(cacheKey, { timestamp: Date.now(), data: baseOrders });
      } finally {
        inFlightOrderPromises.delete(cacheKey);
      }
    }

    const orders = baseOrders;
    return this.filterOrders(orders, filters);
  }

  // Filter orders in memory using standard WebsiteSalesFilterState
  filterOrders(
    orders: WebsiteConsolidatedOrder[],
    filters?: WebsiteSalesFilterState & { batchId?: string; selectedDate?: string }
  ): WebsiteConsolidatedOrder[] {
    if (!filters) return orders;

    return orders.filter(o => {
      if (filters.batchId && o.upload_batch_id !== filters.batchId) return false;
      if (filters.startDate && filters.endDate) {
        if (!o.order_date || o.order_date < filters.startDate || o.order_date > filters.endDate) return false;
      } else if (filters.selectedDate && o.order_date !== filters.selectedDate) {
        return false;
      }

      if (filters.orderIdSearch && filters.orderIdSearch.trim()) {
        const targetId = normalizeOrderId(filters.orderIdSearch);
        const itemOrderId = normalizeOrderId(o.order_id);
        if (itemOrderId !== targetId) return false;
      }

      if (filters.customerNameSearch && filters.customerNameSearch.trim()) {
        const q = normalizeCustomerName(filters.customerNameSearch);
        const oName = normalizeCustomerName(o.customer_name);
        if (!oName.includes(q)) return false;
      }

      if (filters.phoneSearch && filters.phoneSearch.trim()) {
        const q = normalizePhoneDigits(filters.phoneSearch);
        const orderPhone = normalizePhoneDigits(o.phone);
        const rawPhoneDigits = String(o.phone || '').replace(/\D/g, '');
        if (q && !orderPhone.includes(q) && !rawPhoneDigits.includes(q)) return false;
      }

      if (filters.state || filters.city || (filters.states && filters.states.length > 0) || (filters.cities && filters.cities.length > 0) || (filters.pincodes && filters.pincodes.length > 0)) {
        const selectedStates = filters.states && filters.states.length > 0 ? filters.states : (filters.state ? [filters.state] : []);
        const selectedCities = filters.cities && filters.cities.length > 0 ? filters.cities : (filters.city ? [filters.city] : []);
        const selectedPincodes = filters.pincodes && filters.pincodes.length > 0 ? filters.pincodes : [];
        if (!orderMatchesLocationFilter(o, selectedStates, selectedCities, selectedPincodes)) return false;
      }
      if (filters.paymentMode && o.payment_mode !== filters.paymentMode) return false;
      if (filters.offer && o.offer !== filters.offer) return false;

      if (filters.batchIds && filters.batchIds.length > 0 && !filters.batchIds.includes(o.upload_batch_id)) return false;
      if (filters.paymentModes && filters.paymentModes.length > 0 && !filters.paymentModes.includes(o.payment_mode)) return false;
      if (filters.offers && filters.offers.length > 0 && !filters.offers.includes(o.offer || 'No Offer')) return false;

      if (filters.minPrice && !isNaN(parseFloat(filters.minPrice)) && o.price < parseFloat(filters.minPrice)) return false;
      if (filters.maxPrice && !isNaN(parseFloat(filters.maxPrice)) && o.price > parseFloat(filters.maxPrice)) return false;

      if (filters.minRemainingCod && !isNaN(parseFloat(filters.minRemainingCod))) {
        const rem = o.remaining_payable ?? (o.payment_mode === 'COD' ? o.price : 0);
        if (rem < parseFloat(filters.minRemainingCod)) return false;
      }
      if (filters.maxRemainingCod && !isNaN(parseFloat(filters.maxRemainingCod))) {
        const rem = o.remaining_payable ?? (o.payment_mode === 'COD' ? o.price : 0);
        if (rem > parseFloat(filters.maxRemainingCod)) return false;
      }

      if (filters.products && filters.products.length > 0) {
        const hasProd = o.items
          ? o.items.some(it => filters.products!.includes(it.product_name.trim()))
          : filters.products.some(p => o.product_name.includes(p));
        if (!hasProd) return false;
      } else if (filters.product) {
        const prodSearch = filters.product.toLowerCase();
        const hasMatch = o.product_name.toLowerCase().includes(prodSearch) ||
          (o.items && o.items.some(it => it.product_name.toLowerCase().includes(prodSearch)));
        if (!hasMatch) return false;
      }

      if (filters.quantities && filters.quantities.length > 0) {
        const qty = o.total_quantity || 1;
        const matched = filters.quantities.some(q => {
          if (q === '1' && qty === 1) return true;
          if (q === '2' && qty === 2) return true;
          if (q === '3' && qty === 3) return true;
          if (q === '4' && qty === 4) return true;
          if (q === '5+' && qty >= 5) return true;
          return false;
        });
        if (!matched) return false;
      }

      if (filters.orderTypes && filters.orderTypes.length > 0) {
        const itemCount = o.items ? o.items.length : 1;
        const totalQty = o.total_quantity || 1;
        const matched = filters.orderTypes.some(ot => {
          if (ot === 'Single Product Order' && itemCount === 1) return true;
          if (ot === 'Multi Product Order' && itemCount > 1) return true;
          if (ot === 'Single Unit Order' && totalQty === 1) return true;
          if (ot === 'Multi Unit Order' && totalQty > 1) return true;
          if (ot === 'One Product, Multiple Quantity' && itemCount === 1 && totalQty > 1) return true;
          if (ot === 'Multiple Products, Multiple Quantity' && itemCount > 1 && totalQty > 1) return true;
          return false;
        });
        if (!matched) return false;
      }

      if (filters.searchQuery) {
        const q = filters.searchQuery.toLowerCase().trim();
        const matchesId = o.order_id.toLowerCase().includes(q);
        const matchesName = o.customer_name.toLowerCase().includes(q);
        const matchesPhone = o.phone.toLowerCase().includes(q);
        const matchesProd = o.product_name.toLowerCase().includes(q);
        const matchesCity = o.city.toLowerCase().includes(q);
        if (!matchesId && !matchesName && !matchesPhone && !matchesProd && !matchesCity) {
          return false;
        }
      }

      return true;
    });
  }

  // Reprocess existing upload batch using preserved sales_raw_data
  async reprocessUploadBatch(batchId: string): Promise<WebsiteConsolidatedOrder[]> {
    const rawRows = await this.getRawOrderRows(batchId);
    if (rawRows.length === 0) return [];

    const rawObjects = rawRows.map(r => r.raw_data || r);
    const headers = Object.keys(rawObjects[0] || {});
    const mapping = detectColumnMapping(headers);

    const { consolidatedOrders, detectedOrderDates } = consolidateRawRows(rawObjects, mapping, 'Order Total', batchId);
    const mainOrderDate = detectedOrderDates.length > 0 ? detectedOrderDates[0] : getTodayInBusinessTimezone();
    const dateRangeStr = detectedOrderDates.length > 1
      ? `${formatSalesDateShort(detectedOrderDates[0])} – ${formatSalesDateShort(detectedOrderDates[detectedOrderDates.length - 1])}`
      : formatSalesDateShort(mainOrderDate);

    await supabase
      .from('sales_uploads')
      .update({
        order_date_from: mainOrderDate,
        order_date_to: detectedOrderDates.length > 1 ? detectedOrderDates[detectedOrderDates.length - 1] : mainOrderDate,
        unique_orders: consolidatedOrders.length
      })
      .eq('id', batchId);

    await this.saveUploadRecords(
      {
        id: batchId,
        file_name: 'reprocessed.csv',
        uploaded_by: 'System',
        uploaded_at: new Date().toISOString(),
        total_source_rows: rawRows.length,
        total_unique_orders: consolidatedOrders.length,
        valid_rows: rawRows.length,
        invalid_rows: 0,
        duplicate_order_count: 0,
        price_interpretation: 'Order Total',
        status: 'COMPLETED',
        order_date: mainOrderDate,
        order_date_range: dateRangeStr
      },
      [],
      consolidatedOrders
    );

    this.clearCache();
    return consolidatedOrders;
  }

  // Delete an upload batch and all associated records from Supabase and Logistics atomically
  async deleteUploadBatch(batchId: string): Promise<boolean> {
    try {
      const orders = await this.fetchAllPages<{ id: string; order_id: string }>((start, end) =>
        supabase
          .from('sales_orders')
          .select('id, order_id')
          .eq('upload_id', batchId)
          .eq('channel', 'WEBSITE')
          .order('id', { ascending: true })
          .range(start, end)
      );

      const salesOrderIds = (orders || []).map(o => o.id);
      const rawOrderIds = (orders || []).map(o => cleanOrderId(o.order_id));

      // Collect all identifier variants for every order in this batch
      const allBatchVariants = new Set<string>();
      for (const oid of rawOrderIds) {
        getCustomerOrderIdentifierVariants(oid).forEach(v => allBatchVariants.add(v));
      }
      const batchVariantsList = Array.from(allBatchVariants);

      if (salesOrderIds.length > 0) {
        for (let i = 0; i < salesOrderIds.length; i += 300) {
          await supabase.from('sales_order_items').delete().in('sales_order_id', salesOrderIds.slice(i, i + 300));
        }
      }

      // 1. Delete Sales records
      await supabase.from('sales_orders').delete().eq('upload_id', batchId).eq('channel', 'WEBSITE');
      await supabase.from('sales_raw_data').delete().eq('upload_id', batchId);
      await supabase.from('sales_uploads').delete().eq('id', batchId);

      // 2. Synchronize Supabase customer_tracking_shipments:
      // Archive / soft-delete linked shipments so they never remain as orphaned active orders
      if (batchVariantsList.length > 0) {
        for (let i = 0; i < batchVariantsList.length; i += 200) {
          const chunk = batchVariantsList.slice(i, i + 200);
          await supabase
            .from('customer_tracking_shipments')
            .update({
              status: 'Order Deleted',
              raw_status: 'DELETED',
              remarks: 'Batch deleted from Sales',
              updated_at: new Date().toISOString()
            })
            .in('order_id', chunk);

          await supabase
            .from('customer_tracking_shipments')
            .update({
              status: 'Order Deleted',
              raw_status: 'DELETED',
              remarks: 'Batch deleted from Sales',
              updated_at: new Date().toISOString()
            })
            .in('display_order_id', chunk);
        }
      }

      // Also update any shipments directly tagged with this batch_id
      await supabase
        .from('customer_tracking_shipments')
        .update({
          status: 'Order Deleted',
          raw_status: 'DELETED',
          remarks: 'Batch deleted from Sales',
          updated_at: new Date().toISOString()
        })
        .eq('batch_id', batchId);

      // 3. Propagate batch deletion to Logistics Dexie
      await deleteLogisticsOrdersByBatchId(batchId, batchVariantsList);

      // 4. Dispatch live event
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('velmora:batch_deleted', {
          detail: { batchId, orderIds: batchVariantsList, timestamp: Date.now() }
        }));
      }
      this.clearCache();
    } catch (e: any) {
      console.error('[Supabase Error] Table: sales_uploads/orders, Op: DELETE, Message:', e.message);
      throw new Error(`Failed to delete upload batch: ${e.message}`);
    }

    return true;
  }

  // Fetch customer tracking shipments for operations analytics
  async getTrackingShipments(): Promise<any[]> {
    try {
      const { data, error } = await supabase
        .from('customer_tracking_shipments')
        .select('*');
      if (error) {
        console.warn('Error fetching customer_tracking_shipments:', error.message);
        return [];
      }
      return data || [];
    } catch (e) {
      console.warn('customer_tracking_shipments query exception:', e);
      return [];
    }
  }

  // Permanently delete a single order from Sales and propagate deletion to Logistics across all aliases
  async deleteSalesOrder(orderId: string): Promise<{
    success: boolean;
    orderId: string;
    wasDispatched: boolean;
    message?: string;
  }> {
    const cleanId = cleanOrderId(orderId);
    if (!cleanId) throw new Error('Invalid order ID provided for deletion');

    const variants = getCustomerOrderIdentifierVariants(orderId);

    try {
      // 1. Fetch matching sales_orders rows from Supabase using all canonical variants
      const { data: orderRows, error: fetchErr } = await supabase
        .from('sales_orders')
        .select('id, order_id, dispatch_status, extra_data')
        .eq('channel', 'WEBSITE')
        .in('order_id', variants);

      if (fetchErr) {
        console.error('[Supabase Error] Table: sales_orders, Op: SELECT, Message:', fetchErr.message);
        throw new Error(`Failed to locate order in database: ${fetchErr.message}`);
      }

      let wasDispatched = false;

      if (orderRows && orderRows.length > 0) {
        for (const existingOrder of orderRows) {
          if (existingOrder.dispatch_status === 'DISPATCHED' || existingOrder.dispatch_status === 'DELIVERED') {
            wasDispatched = true;
          }

          // A. Delete child line items
          await supabase
            .from('sales_order_items')
            .delete()
            .eq('sales_order_id', existingOrder.id);

          // B. Mark sales_orders as DELETED (tombstone)
          const currentExtra = existingOrder.extra_data || {};
          await supabase
            .from('sales_orders')
            .update({
              order_status: 'DELETED',
              dispatch_status: 'CANCELLED',
              extra_data: {
                ...currentExtra,
                is_deleted: true,
                deleted_at: new Date().toISOString(),
                tombstone: true
              }
            })
            .eq('id', existingOrder.id);
        }

        // C. Clean up raw spreadsheet data for all variants
        await supabase
          .from('sales_raw_data')
          .delete()
          .in('order_id', variants);
      }

      // 2. Synchronize to Supabase customer_tracking_shipments:
      // Archive / soft-delete any matching shipment record for this order and all its aliases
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
      } catch (sbLogErr) {
        console.warn('Supabase customer_tracking_shipments soft-delete note:', sbLogErr);
      }

      // 3. Propagate deletion to Logistics Dexie
      const logRes = await deleteLogisticsOrderByOrderId(cleanId, 'Deleted from Sales');
      if (logRes.wasDispatched) {
        wasDispatched = true;
      }

      // 4. Dispatch live event
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('velmora:order_deleted', {
          detail: { orderId: cleanId, variants, wasDispatched, timestamp: Date.now() }
        }));
      }

      this.clearCache();
      return {
        success: true,
        orderId: cleanId,
        wasDispatched,
        message: `Order #${cleanId} deleted from Sales and Logistics.`
      };
    } catch (err: any) {
      console.error('[Delete Sales Order Failed]', err);
      throw err;
    }
  }

  // Get the most recent sales order date present in the database
  async getLatestSalesDate(): Promise<string> {
    try {
      const { data, error } = await supabase
        .from('sales_orders')
        .select('order_date')
        .eq('channel', 'WEBSITE')
        .neq('order_status', 'DELETED')
        .order('order_date', { ascending: false })
        .limit(1);

      if (!error && data && data.length > 0 && data[0].order_date) {
        return data[0].order_date;
      }
    } catch (e) {
      console.warn('Failed to get latest sales date:', e);
    }
    return getTodayInBusinessTimezone();
  }

  // Get dynamic shipment status counts directly from database & logistics
  async getShipmentStatusCounts(): Promise<ShipmentStatusCounts> {
    try {
      const [totalRes, deliveredRes, dispatchedRes, unfulfilledRes, cancelledRes] = await Promise.all([
        supabase.from('sales_orders').select('*', { count: 'exact', head: true }).eq('channel', 'WEBSITE').neq('order_status', 'DELETED').neq('order_status', 'CANCELLED'),
        supabase.from('sales_orders').select('*', { count: 'exact', head: true }).eq('channel', 'WEBSITE').neq('order_status', 'DELETED').neq('order_status', 'CANCELLED').eq('dispatch_status', 'DELIVERED'),
        supabase.from('sales_orders').select('*', { count: 'exact', head: true }).eq('channel', 'WEBSITE').neq('order_status', 'DELETED').neq('order_status', 'CANCELLED').eq('dispatch_status', 'DISPATCHED'),
        supabase.from('sales_orders').select('*', { count: 'exact', head: true }).eq('channel', 'WEBSITE').neq('order_status', 'DELETED').neq('order_status', 'CANCELLED').eq('dispatch_status', 'UNFULFILLED'),
        supabase.from('sales_orders').select('*', { count: 'exact', head: true }).eq('channel', 'WEBSITE').eq('order_status', 'CANCELLED')
      ]);

      const all = totalRes.count ?? 0;
      let delivered = deliveredRes.count ?? 0;
      let inTransit = dispatchedRes.count ?? 0;
      let unfulfilled = unfulfilledRes.count ?? Math.max(0, all - delivered - inTransit);
      let cancelled = cancelledRes.count ?? 0;

      let pendingAwb = unfulfilled;
      let readyToShip = unfulfilled;
      let readyForPickup = 0;
      let rtoInTransit = 0;

      // Merge Dexie logistics_orders if available for live tracking stages
      try {
        const dexieOrders = await db.logistics_orders.toArray();
        if (dexieOrders && dexieOrders.length > 0) {
          let dPendingAwb = 0;
          let dReadyToShip = 0;
          let dReadyForPickup = 0;
          let dInTransit = 0;
          let dRto = 0;
          let dDelivered = 0;

          for (const o of dexieOrders) {
            if (o.stage === 'trash' || o.status === 'Deleted' || o.status === 'Cancelled') continue;
            const st = (o.status || '').toLowerCase();
            const hasAwb = !!(o.awbNumber && o.awbNumber.trim().length > 0);

            if (st.includes('delivered') || o.stage === 'fulfilled' || o.deliveredDate) {
              dDelivered++;
            } else if (st.includes('rto') || st.includes('return')) {
              dRto++;
            } else if (st.includes('transit') || st.includes('shipped') || o.stage === 'dispatched' || o.stage === 'tracking') {
              dInTransit++;
            } else if (st.includes('pickup')) {
              dReadyForPickup++;
            } else if (hasAwb || st.includes('ready to ship') || o.stage === 'prepare_dispatch') {
              dReadyToShip++;
            } else {
              dPendingAwb++;
              dReadyToShip++;
            }
          }

          if (dReadyForPickup > 0) readyForPickup = dReadyForPickup;
          if (dRto > 0) rtoInTransit = dRto;
          if (dInTransit > 0) inTransit = Math.max(inTransit, dInTransit);
          if (dPendingAwb > 0) pendingAwb = dPendingAwb;
          if (dReadyToShip > 0) readyToShip = dReadyToShip;
        }
      } catch (e) {
        // Fallback gracefully
      }

      return {
        all,
        pendingAwb,
        readyToShip,
        readyForPickup,
        inTransit,
        rtoInTransit,
        delivered,
        cancelled
      };
    } catch (err) {
      console.error('Failed to get shipment status counts:', err);
      return {
        all: 0,
        pendingAwb: 0,
        readyToShip: 0,
        readyForPickup: 0,
        inTransit: 0,
        rtoInTransit: 0,
        delivered: 0
      };
    }
  }

  // Fast server-side paginated, searchable, sortable orders query
  async getOrdersPaginated(params: GetOrdersPaginatedParams): Promise<PaginatedOrdersResult> {
    await this.checkAndMigrateLocalStorage();

    const page = Math.max(1, params.page || 1);
    const pageSize = Math.max(1, Math.min(params.pageSize || 25, 100));
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    let query = supabase
      .from('sales_orders')
      .select('*', { count: 'exact' })
      .eq('channel', 'WEBSITE')
      .neq('order_status', 'DELETED');

    if (params.search && params.search.trim()) {
      const mode = params.searchMode || 'order';
      const rawSearch = params.search.trim();
      const cleanSearch = rawSearch.replace(/^#/, '').trim();

      if (mode === 'order') {
        // Strict Order ID match: Search only order ID, normalize optional # prefix and whitespace
        query = query.or(`order_id.eq.${cleanSearch},order_id.eq.#${cleanSearch},order_id.ilike.%${cleanSearch}%`);
      } else if (mode === 'customer') {
        // Customer Name: Case-insensitive partial matching
        query = query.ilike('customer_name', `%${rawSearch}%`);
      } else if (mode === 'phone') {
        // Phone: Search only phone numbers, normalize formatting
        const cleanDigits = rawSearch.replace(/\D/g, '');
        if (cleanDigits.length >= 10) {
          const last10 = cleanDigits.slice(-10);
          query = query.or(`phone.ilike.%${last10}%,phone.ilike.%${cleanDigits}%,phone.ilike.%${rawSearch}%`);
        } else if (cleanDigits.length > 0) {
          query = query.or(`phone.ilike.%${cleanDigits}%,phone.ilike.%${rawSearch}%`);
        } else {
          query = query.ilike('phone', `%${rawSearch}%`);
        }
      } else if (mode === 'product') {
        // Product: Search only product names and descriptions
        query = query.or(`extra_data->>product_name.ilike.%${rawSearch}%,extra_data->>order_formatted.ilike.%${rawSearch}%`);
      } else if (mode === 'city') {
        // City: Strict city search
        query = query.ilike('city', `%${rawSearch}%`);
      } else if (mode === 'awb') {
        // AWB: Search only waybill / AWB numbers
        query = query.or(`extra_data->>awb_number.ilike.%${rawSearch}%`);
      } else {
        // All Fields: Search across all supported fields
        query = query.or(
          `order_id.ilike.%${cleanSearch}%,customer_name.ilike.%${rawSearch}%,phone.ilike.%${rawSearch}%,city.ilike.%${rawSearch}%,extra_data->>product_name.ilike.%${rawSearch}%`
        );
      }
    }

    // 1. General Date Range (Order Date)
    if (params.dateFrom && params.dateTo) {
      query = query.gte('order_date', params.dateFrom).lte('order_date', params.dateTo);
    } else if (params.dateFrom) {
      query = query.gte('order_date', params.dateFrom);
    } else if (params.dateTo) {
      query = query.lte('order_date', params.dateTo);
    }

    // 1b. Manifested Date (dispatch_date)
    if (params.manifestDateFrom && params.manifestDateTo) {
      query = query.gte('dispatch_date', params.manifestDateFrom).lte('dispatch_date', params.manifestDateTo);
    } else if (params.manifestDateFrom) {
      query = query.gte('dispatch_date', params.manifestDateFrom);
    } else if (params.manifestDateTo) {
      query = query.lte('dispatch_date', params.manifestDateTo);
    }

    // 1c. Delivered Date
    if (params.deliveredDateFrom && params.deliveredDateTo) {
      query = query.gte('dispatch_date', params.deliveredDateFrom).lte('dispatch_date', params.deliveredDateTo);
    } else if (params.deliveredDateFrom) {
      query = query.gte('dispatch_date', params.deliveredDateFrom);
    } else if (params.deliveredDateTo) {
      query = query.lte('dispatch_date', params.deliveredDateTo);
    }

    // 2. Payment Modes Filter (Prepaid, COD, Partial COD)
    const rawModes: string[] = [];
    if (params.paymentModes && params.paymentModes.length > 0) {
      rawModes.push(...params.paymentModes);
    } else if (params.paymentMode && params.paymentMode.toUpperCase() !== 'ALL') {
      rawModes.push(params.paymentMode);
    }

    if (rawModes.length > 0) {
      const selectedDbModes = new Set<string>();
      rawModes.forEach(m => {
        const norm = m.trim().toUpperCase();
        if (norm === 'PREPAID') {
          selectedDbModes.add('PREPAID');
        } else if (norm === 'PARTIAL COD' || norm === 'PARTIAL' || norm === 'PARTIAL_COD') {
          selectedDbModes.add('PARTIAL COD');
        } else if (norm === 'COD' || norm === 'FULL COD') {
          selectedDbModes.add('COD');
        }
      });

      const modesArr = Array.from(selectedDbModes);
      // If user selected a proper subset of the 3 payment modes, apply exact in() filter
      if (modesArr.length > 0 && modesArr.length < 3) {
        query = query.in('payment_mode', modesArr);
      }
    }

    // 2b. Fulfillment Status Filter (Fulfilled, Unfulfilled) - kept distinct from courier dispatch_status!
    const rawFulfillment: string[] = [];
    if (params.fulfillmentStatuses && params.fulfillmentStatuses.length > 0) {
      rawFulfillment.push(...params.fulfillmentStatuses);
    } else if (params.fulfillmentStatus && params.fulfillmentStatus.toUpperCase() !== 'ALL') {
      rawFulfillment.push(params.fulfillmentStatus);
    }

    if (rawFulfillment.length > 0) {
      const norms = rawFulfillment.map(f => f.trim().toUpperCase());
      const hasFulfilled = norms.includes('FULFILLED');
      const hasUnfulfilled = norms.includes('UNFULFILLED');

      const hasPartial = norms.includes('PARTIALLY FULFILLED') || norms.includes('PARTIAL');
      if (hasFulfilled && !hasUnfulfilled && !hasPartial) {
        query = query.eq('order_status', 'FULFILLED');
      } else if (hasUnfulfilled && !hasFulfilled && !hasPartial) {
        query = query.neq('order_status', 'FULFILLED').neq('order_status', 'PARTIAL_FULFILLED');
      } else if (hasPartial && !hasFulfilled && !hasUnfulfilled) {
        query = query.eq('order_status', 'PARTIAL_FULFILLED');
      }
    }

    // 3. Zones / States Filter
    if (params.zones && params.zones.length > 0) {
      const zoneStates: string[] = [];
      params.zones.forEach(z => {
        if (z === 'Zone A') zoneStates.push('Tamil Nadu');
        if (z === 'Zone B') zoneStates.push('Kerala', 'Karnataka', 'Andhra Pradesh', 'Telangana', 'Puducherry');
        if (z === 'Zone C') zoneStates.push('Maharashtra', 'Delhi', 'Gujarat', 'West Bengal');
        if (z === 'Zone D') zoneStates.push('Uttar Pradesh', 'Madhya Pradesh', 'Rajasthan', 'Punjab', 'Haryana', 'Bihar', 'Odisha');
        if (z === 'Zone E') zoneStates.push('Assam', 'Jammu', 'Kashmir', 'Manipur', 'Meghalaya', 'Tripura', 'Nagaland');
      });
      if (zoneStates.length > 0) {
        query = query.or(zoneStates.map(s => `state.ilike.%${s}%`).join(','));
      }
    } else if (params.state && params.state !== 'ALL') {
      query = query.ilike('state', `%${params.state}%`);
    }

    const ss = (params.shipmentStatus || '').trim().toLowerCase();
    const isCancelledSection = ss === 'cancelled orders' || ss === 'cancelled';

    if (isCancelledSection) {
      query = query.eq('order_status', 'CANCELLED');
    } else {
      query = query.neq('order_status', 'CANCELLED');
      if (ss && ss !== 'all shipments' && ss !== 'all') {
        if (ss === 'delivered') {
          query = query.eq('dispatch_status', 'DELIVERED');
        } else if (ss === 'pending awb') {
          query = query.eq('dispatch_status', 'UNFULFILLED');
        } else if (ss === 'ready to ship') {
          query = query.eq('dispatch_status', 'UNFULFILLED');
        } else if (ss === 'in transit') {
          query = query.eq('dispatch_status', 'DISPATCHED');
        } else if (ss === 'rto - in transit') {
          query = query.ilike('dispatch_status', '%RTO%');
        } else if (ss === 'ready for pickup') {
          query = query.ilike('dispatch_status', '%PICKUP%');
        }
      }
    }

    const sortBy = params.sortBy || 'order_date';
    const ascending = params.sortOrder === 'asc';

    query = query.order(sortBy, { ascending }).order('id', { ascending: true }).range(from, to);

    const { data: orderRows, count, error } = await query;

    if (error) {
      console.error('[Supabase Error] getOrdersPaginated failed:', error);
      throw new Error(error.message || 'Failed to fetch paginated orders');
    }

    const totalCount = count ?? 0;
    const totalPages = Math.ceil(totalCount / pageSize) || 1;

    if (!orderRows || orderRows.length === 0) {
      return {
        orders: [],
        totalCount,
        page,
        pageSize,
        totalPages
      };
    }

    // Fetch line items for this specific page of orders
    const salesOrderIds = orderRows.map(o => o.id);
    const { data: itemRows } = await supabase
      .from('sales_order_items')
      .select('*')
      .in('sales_order_id', salesOrderIds)
      .order('id', { ascending: true });

    const itemsByOrderId = new Map<string, WebsiteOrderItem[]>();
    (itemRows || []).forEach(it => {
      if (!itemsByOrderId.has(it.sales_order_id)) {
        itemsByOrderId.set(it.sales_order_id, []);
      }
      itemsByOrderId.get(it.sales_order_id)!.push({
        id: it.id,
        website_order_id: it.sales_order_id,
        product_name: it.product_name,
        product_code: it.product_code,
        quantity: Number(it.quantity) || 1,
        unit_price: it.unit_price != null ? Number(it.unit_price) : null,
        line_total: it.line_total != null ? Number(it.line_total) : null
      });
    });

    // Fetch upload batch file names for this page
    const uploadIds = Array.from(new Set(orderRows.map(o => o.upload_id).filter(Boolean)));
    const uploadMap = new Map<string, string>();
    if (uploadIds.length > 0) {
      const { data: uploadRows } = await supabase
        .from('sales_uploads')
        .select('id, file_name')
        .in('id', uploadIds);
      (uploadRows || []).forEach(u => uploadMap.set(u.id, u.file_name));
    }

    // Fetch Logistics records from Dexie for shipment status / AWB
    let logisticsMap = new Map<string, any>();
    try {
      const rawIds = orderRows.map(o => cleanOrderId(o.order_id));
      const dbRecs = await db.logistics_orders.where('orderId').anyOfIgnoreCase(rawIds).toArray();
      dbRecs.forEach(rec => {
        const cid = cleanOrderId(rec.orderId).toLowerCase();
        logisticsMap.set(cid, rec);
      });
    } catch (e) {
      // Dexie read fallback
    }

    const orders: WebsiteConsolidatedOrder[] = orderRows.map(o => {
      const extra = o.extra_data || {};
      const items = itemsByOrderId.get(o.id) || [];
      const logRec = logisticsMap.get(cleanOrderId(o.order_id).toLowerCase());

      const productNames = items.length > 0
        ? Array.from(new Set(items.map(it => it.product_name))).join(', ')
        : extra.product_name || 'N/A';

      const orderFormatted = items.length > 0
        ? items.map(it => `${it.product_name} × ${it.quantity}`).join(' | ')
        : extra.order_formatted || `${productNames} × ${o.total_quantity || 1}`;

      const rawState = o.state || 'Unspecified';
      const rawCity = o.city || 'Unspecified';
      const rawPincode = o.pincode || '';
      const canonicalLoc = resolveCanonicalLocation(rawState, rawCity, rawPincode);

      const awb = logRec?.awbNumber || extra.awb_number || o.awb_number || '';
      const courier = logRec?.courier || extra.courier || o.courier || '';
      const shipmentStatus = logRec?.status || logRec?.stage || (awb ? 'Dispatched' : (o.dispatch_status === 'DELIVERED' ? 'Delivered' : 'Pending Manifest'));

      return {
        id: o.id,
        order_id: o.order_id,
        customer_name: o.customer_name || 'N/A',
        address: extra.address || '',
        state: rawState,
        city: rawCity,
        pincode: rawPincode,
        canonicalState: canonicalLoc.stateName,
        canonicalStateKey: canonicalLoc.stateKey || normalizeLocationKey(canonicalLoc.stateName),
        canonicalCity: canonicalLoc.cityName,
        canonicalCityKey: canonicalLoc.cityKey || normalizeLocationKey(canonicalLoc.cityName),
        canonicalPincode: canonicalLoc.pincode || rawPincode,
        order_formatted: orderFormatted,
        product_name: productNames,
        total_quantity: Number(o.total_quantity) || 1,
        offer: o.offer || 'No Offer',
        price: Number(o.order_total) || 0,
        phone: o.phone || '',
        payment_mode: o.payment_mode || 'UNKNOWN',
        source_payment_mode: o.source_payment_method || 'Unknown',
        source_payment_method: o.source_payment_method || 'Unknown',
        advance_paid: Number(o.advance_paid) || 0,
        remaining_payable: Number(o.remaining_cod) || 0,
        payment_classification_reason: extra.payment_classification_reason || '',
        order_date: o.order_date,
        original_order_date: extra.original_order_date || o.order_date,
        upload_batch_id: o.upload_id,
        batch_file_name: uploadMap.get(o.upload_id) || '',
        data_conflict: extra.data_conflict || false,
        conflict_details: extra.conflict_details || '',
        created_at: o.created_at,
        items,
        fulfillment_status: o.order_status === 'CANCELLED' || extra.cancellation?.status === 'CANCELLED'
          ? 'Cancelled'
          : (normalizeShopifyFulfillmentStatus(extra.fulfillment_status) || 
             (o.order_status === 'FULFILLED' || o.dispatch_status === 'DELIVERED' ? 'Fulfilled' : 
              (o.order_status === 'PARTIAL_FULFILLED' ? 'Partially Fulfilled' : 'Unfulfilled'))),
        financial_status: extra.financial_status || (o.payment_mode === 'PREPAID' ? 'paid' : 'pending'),
        awb_number: awb,
        courier: courier,
        shipment_status: shipmentStatus,
        raw_status: extra.delhivery_current_status || extra.raw_status || '',
        delhivery_remarks: extra.delhivery_remarks || '',
        extra_data: extra,
        fulfilled_date: extra.fulfilled_date || o.dispatch_date || '',
        order_status: o.order_status,
        cancellation: extra.cancellation || (o.order_status === 'CANCELLED' ? {
          status: 'CANCELLED',
          reason: extra.cancellation_reason || 'Order cancelled',
          notes: extra.cancellation_notes,
          requested_by: extra.cancellation_requested_by || 'Sales Team',
          requested_at: extra.cancellation_requested_at || o.updated_at || o.created_at,
          confirmed_by: extra.cancellation_confirmed_by || 'Sales Team',
          confirmed_at: extra.cancellation_confirmed_at || o.updated_at || o.created_at,
          logistics_action: extra.logistics_action || 'CONFIRMED'
        } : undefined)
      };
    });

    return {
      orders,
      totalCount,
      page,
      pageSize,
      totalPages
    };
  }

  // Fetch complete details for a single order including raw rows, line items, and logistics
  async getFullOrderDetails(orderId: string): Promise<WebsiteFullOrderDetails> {
    const cleanId = cleanOrderId(orderId);

    // 1. Fetch sales_order
    const { data: orderRow, error: orderErr } = await supabase
      .from('sales_orders')
      .select('*')
      .eq('channel', 'WEBSITE')
      .eq('order_id', cleanId)
      .single();

    if (orderErr || !orderRow) {
      throw new Error(`Order #${cleanId} not found in database: ${orderErr?.message || 'Not found'}`);
    }

    // 2. Fetch sales_order_items
    const { data: itemRows } = await supabase
      .from('sales_order_items')
      .select('*')
      .eq('sales_order_id', orderRow.id)
      .order('id', { ascending: true });

    // 3. Fetch sales_raw_data for deep metadata
    const { data: rawRows } = await supabase
      .from('sales_raw_data')
      .select('raw_data')
      .eq('order_id', cleanId);

    // 4. Fetch source upload batch
    let sourceFile: any = undefined;
    if (orderRow.upload_id) {
      const { data: uploadRow } = await supabase
        .from('sales_uploads')
        .select('id, file_name, uploaded_at')
        .eq('id', orderRow.upload_id)
        .single();
      if (uploadRow) sourceFile = uploadRow;
    }

    // 5. Fetch authoritative shipment from Supabase customer_tracking_shipments & Dexie logistics_orders
    let trackingShipment: any = null;
    try {
      const extraAwb = String(orderRow.extra_data?.awb_number || '').replace(/[^a-zA-Z0-9-]/g, '').trim();
      let query = supabase.from('customer_tracking_shipments').select('*');
      if (extraAwb) {
        query = query.or(`order_id.eq.${cleanId},display_order_id.eq.${cleanId},awb_number.eq.${extraAwb}`);
      } else {
        query = query.or(`order_id.eq.${cleanId},display_order_id.eq.${cleanId}`);
      }
      const { data: shipRows } = await query.limit(1);
      if (shipRows && shipRows.length > 0) trackingShipment = shipRows[0];
    } catch (e) {
      console.warn('customer_tracking_shipments fetch fallback:', e);
    }

    let logisticsData: any = {};
    try {
      const logRec = await db.logistics_orders.where('orderId').equals(cleanId).first();
      if (logRec) logisticsData = logRec;
    } catch (e) {}

    // Extract deep fields from rawRows
    const raw0 = rawRows && rawRows.length > 0 ? (rawRows[0].raw_data || {}) : {};
    const email = raw0.Email || raw0.email || '';
    const subtotal = Number(raw0.Subtotal || raw0.subtotal) || Number(orderRow.order_total) || 0;
    const shipping = Number(raw0.Shipping || raw0.shipping) || 0;
    const taxes = Number(raw0.Taxes || raw0.taxes) || 0;
    const discountAmount = Number(raw0['Discount Amount'] || raw0.discount_amount) || 0;
    const discountCode = raw0['Discount Code'] || raw0.discount_code || orderRow.offer || 'No Offer';
    const refundedAmount = Number(raw0['Refunded Amount'] || raw0.refunded_amount) || 0;
    const financialStatus = (raw0['Financial Status'] || orderRow.extra_data?.financial_status || (orderRow.payment_mode === 'PREPAID' ? 'paid' : 'pending')).toLowerCase();
    
    const isCancelledOrder = orderRow.order_status === 'CANCELLED' || 
                             orderRow.dispatch_status === 'CANCELLED' ||
                             Boolean(orderRow.extra_data?.cancellation);

    const isTerminalDelivered = !isCancelledOrder && (
      orderRow.dispatch_status === 'DELIVERED' ||
      (orderRow.extra_data?.fulfillment_status || '').toLowerCase() === 'fulfilled' ||
      (trackingShipment?.status || '').toLowerCase().includes('deliv') ||
      Boolean(orderRow.extra_data?.delivered_date || trackingShipment?.delivered_date)
    );

    const fulfillmentStatus = isCancelledOrder
      ? 'cancelled'
      : isTerminalDelivered
      ? 'fulfilled'
      : (raw0['Fulfillment Status'] || orderRow.extra_data?.fulfillment_status || 'unfulfilled').toLowerCase();

    // Determine courier and AWB with priority: tracking shipment > extra_data > valid Dexie record
    const awb = 
      trackingShipment?.awb_number || 
      orderRow.extra_data?.awb_number || 
      (logisticsData.awbNumber && logisticsData.status !== 'Deleted' ? logisticsData.awbNumber : '') || 
      '';

    const courier = 
      trackingShipment?.courier || 
      orderRow.extra_data?.courier || 
      (logisticsData.courier && logisticsData.status !== 'Deleted' ? logisticsData.courier : '') || 
      (isTerminalDelivered ? 'ST Courier' : '');

    // Determine delivered date
    const deliveredDate = 
      trackingShipment?.delivered_date || 
      orderRow.extra_data?.delivered_date || 
      (logisticsData.deliveredDate && logisticsData.status !== 'Deleted' ? logisticsData.deliveredDate : '') || 
      (isTerminalDelivered ? (orderRow.dispatch_date || orderRow.order_date) : '');

    // Determine authoritative logistics status - protect terminal delivery from stale 'Deleted'
    let resolvedLogisticsStatus = 'Unfulfilled';
    if (isCancelledOrder) {
      resolvedLogisticsStatus = 'Cancelled';
    } else if (isTerminalDelivered) {
      resolvedLogisticsStatus = 'Delivered';
    } else if (trackingShipment?.status) {
      resolvedLogisticsStatus = trackingShipment.status;
    } else if (logisticsData.status && logisticsData.status !== 'Deleted') {
      resolvedLogisticsStatus = logisticsData.status;
    } else if (awb) {
      resolvedLogisticsStatus = 'In Transit';
    }

    // Map items with SKU and unit prices
    const items = (itemRows && itemRows.length > 0) ? itemRows.map((it: any, i: number) => {
      const matchingRaw = (rawRows || [])[i]?.raw_data || {};
      return {
        id: it.id,
        product_name: it.product_name,
        sku: matchingRaw['Lineitem sku'] || it.product_code || '-',
        quantity: Number(it.quantity) || 1,
        unit_price: Number(it.unit_price) || (Number(matchingRaw['Lineitem price']) || 0),
        line_total: Number(it.line_total) || ((Number(it.unit_price) || 0) * (Number(it.quantity) || 1)),
        fulfillment_status: matchingRaw['Lineitem fulfillment status'] || fulfillmentStatus
      };
    }) : [{
      id: 'default-item',
      product_name: orderRow.extra_data?.product_name || 'Standard Products',
      sku: raw0['Lineitem sku'] || '-',
      quantity: Number(orderRow.total_quantity) || 1,
      unit_price: Number(orderRow.order_total) || 0,
      line_total: Number(orderRow.order_total) || 0,
      fulfillment_status: fulfillmentStatus
    }];

    // Construct addresses
    const shippingAddress = {
      name: raw0['Shipping Name'] || orderRow.customer_name || 'N/A',
      street: raw0['Shipping Street'] || raw0['Shipping Address1'] || orderRow.extra_data?.address || '-',
      city: raw0['Shipping City'] || orderRow.city || '-',
      state: raw0['Shipping Province Name'] || raw0['Shipping Province'] || orderRow.state || '-',
      pincode: String(raw0['Shipping Zip'] || orderRow.pincode || '-').replace(/^'/, ''),
      country: raw0['Shipping Country'] || 'India',
      phone: String(raw0['Shipping Phone'] || orderRow.phone || '')
    };

    const billingAddress = {
      name: raw0['Billing Name'] || orderRow.customer_name || 'N/A',
      street: raw0['Billing Street'] || raw0['Billing Address1'] || shippingAddress.street,
      city: raw0['Billing City'] || orderRow.city || shippingAddress.city,
      state: raw0['Billing Province Name'] || raw0['Billing Province'] || orderRow.state || shippingAddress.state,
      pincode: String(raw0['Billing Zip'] || orderRow.pincode || shippingAddress.pincode).replace(/^'/, ''),
      country: raw0['Billing Country'] || 'India',
      phone: String(raw0['Billing Phone'] || orderRow.phone || '')
    };

    // Tracking URL generator
    let trackingUrl = '';
    if (awb) {
      const cLower = courier.toLowerCase();
      if (cLower.includes('delhivery')) {
        trackingUrl = `https://www.delhivery.com/track/package/${awb}`;
      } else if (cLower.includes('bluedart')) {
        trackingUrl = `https://www.bluedart.com/tracking?handler=traking&trackFor=0&action=awb&awbNo=${awb}`;
      } else if (cLower.includes('st courier') || cLower.includes('st_courier')) {
        trackingUrl = `https://stcourier.com/`;
      } else if (cLower.includes('amazon')) {
        trackingUrl = `https://track.amazon.in/tracking/${awb}`;
      }
    }

    // Timeline events
    const timeline: any[] = [];
    if (raw0['Created at'] || orderRow.created_at) {
      timeline.push({
        title: 'Order Placed by Customer',
        timestamp: raw0['Created at'] || orderRow.created_at,
        description: `Customer placed order #${cleanId} via Website (${orderRow.payment_mode})`,
        type: 'order'
      });
    }
    if (raw0['Paid at']) {
      timeline.push({
        title: 'Payment Confirmed',
        timestamp: raw0['Paid at'],
        description: `Full payment received via ${orderRow.source_payment_method}`,
        type: 'payment'
      });
    }
    if (sourceFile?.uploaded_at) {
      timeline.push({
        title: 'Imported to Velmora Sales System',
        timestamp: sourceFile.uploaded_at,
        description: `File batch: ${sourceFile.file_name}`,
        type: 'system'
      });
    }
    if (logisticsData.manifestedDate || logisticsData.dispatchDate || orderRow.dispatch_date) {
      timeline.push({
        title: 'Handed Over to Courier',
        timestamp: logisticsData.manifestedDate || logisticsData.dispatchDate || orderRow.dispatch_date,
        description: `Courier: ${courier || 'Assigned Courier'}, AWB: ${awb || 'Pending'}`,
        type: 'fulfillment'
      });
    }
    if (deliveredDate && isTerminalDelivered) {
      timeline.push({
        title: 'Delivered to Customer',
        timestamp: deliveredDate,
        description: `Shipment marked delivered via ${courier || 'Courier'} (AWB: ${awb || 'N/A'})`,
        type: 'fulfillment'
      });
    } else if (logisticsData.deliveredDate) {
      timeline.push({
        title: 'Delivered to Customer',
        timestamp: logisticsData.deliveredDate,
        description: 'Shipment marked delivered in Logistics',
        type: 'fulfillment'
      });
    }

    return {
      order: {
        id: orderRow.id,
        order_id: cleanId,
        customer_name: orderRow.customer_name,
        address: shippingAddress.street,
        state: orderRow.state,
        city: orderRow.city,
        pincode: orderRow.pincode,
        order_formatted: orderRow.extra_data?.order_formatted || items.map(it => `${it.product_name} × ${it.quantity}`).join(' | '),
        product_name: items.map(it => it.product_name).join(', '),
        total_quantity: Number(orderRow.total_quantity) || 1,
        offer: orderRow.offer || 'No Offer',
        price: Number(orderRow.order_total) || 0,
        phone: orderRow.phone,
        payment_mode: orderRow.payment_mode,
        source_payment_mode: orderRow.source_payment_method,
        source_payment_method: orderRow.source_payment_method,
        advance_paid: Number(orderRow.advance_paid) || 0,
        remaining_payable: Number(orderRow.remaining_cod) || 0,
        payment_classification_reason: orderRow.extra_data?.payment_classification_reason || '',
        order_date: orderRow.order_date,
        original_order_date: orderRow.extra_data?.original_order_date || orderRow.order_date,
        upload_batch_id: orderRow.upload_id,
        batch_file_name: sourceFile?.file_name || '',
        created_at: orderRow.created_at,
        items,
        fulfillment_status: fulfillmentStatus,
        financial_status: financialStatus,
        awb_number: awb,
        courier: courier,
        fulfilled_date: orderRow.extra_data?.fulfilled_date || deliveredDate || orderRow.dispatch_date || '',
        delivered_date: deliveredDate,
        email,
        subtotal,
        shipping_charges: shipping,
        taxes,
        discount_amount: discountAmount,
        refund_amount: refundedAmount,
        shipment_status: resolvedLogisticsStatus,
        tracking_url: trackingUrl
      },
      rawRows: rawRows ? rawRows.map(r => r.raw_data) : [],
      email,
      billingAddress,
      shippingAddress,
      items,
      financials: {
        subtotal,
        discount_amount: discountAmount,
        discount_code: discountCode,
        shipping_charges: shipping,
        taxes,
        total: Number(orderRow.order_total) || 0,
        advance_paid: Number(orderRow.advance_paid) || 0,
        remaining_cod: Number(orderRow.remaining_cod) || 0,
        refunded_amount: refundedAmount,
        payment_method: orderRow.source_payment_method || orderRow.payment_mode,
        financial_status: financialStatus
      },
      logistics: {
        stage: isTerminalDelivered ? 'fulfilled' : (logisticsData.status === 'Deleted' ? 'tracking' : (logisticsData.stage || 'tracking')),
        status: resolvedLogisticsStatus,
        courier,
        awb_number: awb,
        tracking_url: trackingUrl,
        manifested_date: logisticsData.manifestedDate || orderRow.dispatch_date,
        dispatched_date: orderRow.dispatch_date || logisticsData.dispatchDate,
        delivered_date: deliveredDate,
        tracking_history: logisticsData.trackingHistory || []
      },
      sourceFile,
      timeline
    };
  }

  // ==========================================
  // ORDER CANCELLATION WORKFLOW METHODS
  // ==========================================

  // 1. Request or Confirm Cancellation (from Website Sales)
  async cancelOrder(params: {
    orderId: string;
    reason: string;
    notes?: string;
    requestedBy?: string;
  }): Promise<{ success: boolean; mode: 'DIRECT_CANCELLED' | 'REQUESTED_LOGISTICS'; message: string }> {
    await this.checkAndMigrateLocalStorage();
    const cleanId = cleanOrderId(params.orderId);
    const requestedBy = params.requestedBy || 'Sales Team';
    const now = new Date().toISOString();

    if (!params.reason || !params.reason.trim()) {
      throw new Error('A cancellation reason is required');
    }

    // Fetch existing order from Supabase
    const { data: orderRow, error: fetchErr } = await supabase
      .from('sales_orders')
      .select('*')
      .eq('channel', 'WEBSITE')
      .or(`order_id.eq.${cleanId},order_id.eq.#${cleanId}`)
      .neq('order_status', 'DELETED')
      .single();

    if (fetchErr || !orderRow) {
      throw new Error(`Order #${cleanId} not found in database`);
    }

    if (orderRow.order_status === 'CANCELLED') {
      throw new Error(`Order #${cleanId} is already cancelled`);
    }

    const extra = orderRow.extra_data || {};
    if (extra.cancellation && extra.cancellation.status === 'PENDING_LOGISTICS_APPROVAL') {
      throw new Error(`Order #${cleanId} already has an active pending cancellation request awaiting Logistics review`);
    }

    // Check courier & logistics status from Dexie and Supabase
    let dexieOrder: any = null;
    try {
      dexieOrder = await db.logistics_orders.where('orderId').equalsIgnoreCase(cleanId).first();
    } catch (e) {
      // dexie fallback
    }

    const hasAwb = Boolean(orderRow.awb_number || extra.awb_number || dexieOrder?.awbNumber);
    const isDelivered = orderRow.dispatch_status === 'DELIVERED' || dexieOrder?.status?.toLowerCase().includes('deliv');
    const isDispatched = hasAwb || orderRow.dispatch_status === 'DISPATCHED' || dexieOrder?.stage === 'dispatched' || dexieOrder?.stage === 'tracking';

    if (isDelivered) {
      throw new Error(`Cannot cancel order #${cleanId} because it is already Delivered. Standard cancellation is prevented. Please direct customer to Returns & Refunds.`);
    }

    if (isDispatched) {
      // Dispatched / In Transit / Manifested: Submit request for Logistics to review
      const cancellationData: OrderCancellationData = {
        status: 'PENDING_LOGISTICS_APPROVAL',
        reason: params.reason,
        notes: params.notes,
        requested_by: requestedBy,
        requested_at: now,
        logistics_action: 'PENDING_REVIEW',
        previous_fulfillment_status: extra.fulfillment_status || orderRow.order_status || 'unfulfilled',
        previous_shipment_status: dexieOrder?.status || (hasAwb ? 'Dispatched' : 'Pending Manifest'),
        audit_trail: [
          ...(extra.cancellation?.audit_trail || []),
          {
            action: 'CANCELLATION_REQUESTED',
            actor: requestedBy,
            timestamp: now,
            reason: params.reason,
            notes: params.notes
          }
        ]
      };

      const updatedExtra = {
        ...extra,
        cancellation: cancellationData
      };

      const { error: updateErr } = await supabase
        .from('sales_orders')
        .update({
          extra_data: updatedExtra,
          updated_at: now
        })
        .eq('id', orderRow.id);

      if (updateErr) {
        throw new Error(`Failed to submit cancellation request: ${updateErr.message}`);
      }

      // Update Dexie logistics_orders
      if (dexieOrder) {
        await db.logistics_orders.update(dexieOrder.id!, {
          cancellationStatus: 'Requested',
          cancellationReason: params.reason,
          cancellationNotes: params.notes,
          cancellationRequestedAt: now,
          cancellationRequestedBy: requestedBy,
          remarks: `Cancellation Requested: ${params.reason}`
        });
      }

      window.dispatchEvent(new CustomEvent('velmora:website_sales_updated', { detail: { orderId: cleanId } }));
      window.dispatchEvent(new CustomEvent('velmora:logistics_order_updated', { detail: { orderId: cleanId } }));

      this.clearCache();
      return {
        success: true,
        mode: 'REQUESTED_LOGISTICS',
        message: `Cancellation requested for Order #${cleanId}. Submitted to Logistics for shipment review.`
      };
    } else {
      // Un-dispatched / Not manifested: Direct cancellation
      const cancellationData: OrderCancellationData = {
        status: 'CANCELLED',
        reason: params.reason,
        notes: params.notes,
        requested_by: requestedBy,
        requested_at: now,
        confirmed_by: requestedBy,
        confirmed_at: now,
        logistics_action: 'CONFIRMED',
        logistics_notes: 'Direct pre-dispatch cancellation',
        previous_fulfillment_status: extra.fulfillment_status || orderRow.order_status || 'unfulfilled',
        previous_shipment_status: dexieOrder?.status || 'Pending Manifest',
        audit_trail: [
          ...(extra.cancellation?.audit_trail || []),
          {
            action: 'DIRECT_CANCELLATION_CONFIRMED',
            actor: requestedBy,
            timestamp: now,
            reason: params.reason,
            notes: params.notes
          }
        ]
      };

      const updatedExtra = {
        ...extra,
        cancellation: cancellationData,
        fulfillment_status: 'cancelled'
      };

      const { error: updateErr } = await supabase
        .from('sales_orders')
        .update({
          order_status: 'CANCELLED',
          dispatch_status: 'CANCELLED',
          extra_data: updatedExtra,
          updated_at: now
        })
        .eq('id', orderRow.id);

      if (updateErr) {
        throw new Error(`Failed to cancel order: ${updateErr.message}`);
      }

      // Update Dexie logistics_orders
      if (dexieOrder) {
        await db.logistics_orders.update(dexieOrder.id!, {
          status: 'Cancelled',
          stage: 'trash',
          cancellationStatus: 'Completed',
          remarks: `Order Cancelled: ${params.reason}`
        });
      }

      window.dispatchEvent(new CustomEvent('velmora:website_sales_updated', { detail: { orderId: cleanId } }));
      window.dispatchEvent(new CustomEvent('velmora:logistics_order_updated', { detail: { orderId: cleanId } }));

      this.clearCache();
      return {
        success: true,
        mode: 'DIRECT_CANCELLED',
        message: `Order #${cleanId} cancelled successfully`
      };
    }
  }

  // 2. Logistics Confirms Cancellation
  async confirmLogisticsCancellation(params: {
    orderId: string;
    confirmedBy?: string;
    logisticsNotes?: string;
  }): Promise<{ success: boolean; message: string }> {
    const cleanId = cleanOrderId(params.orderId);
    const confirmedBy = params.confirmedBy || 'Logistics Team';
    const now = new Date().toISOString();

    const { data: orderRow, error: fetchErr } = await supabase
      .from('sales_orders')
      .select('*')
      .eq('channel', 'WEBSITE')
      .or(`order_id.eq.${cleanId},order_id.eq.#${cleanId}`)
      .neq('order_status', 'DELETED')
      .single();

    if (fetchErr || !orderRow) {
      throw new Error(`Order #${cleanId} not found in database`);
    }

    const extra = orderRow.extra_data || {};
    const existingCanc = extra.cancellation || {};

    const updatedCancellation: OrderCancellationData = {
      ...existingCanc,
      status: 'CANCELLED',
      reason: existingCanc.reason || 'Logistics confirmed cancellation',
      requested_by: existingCanc.requested_by || 'Sales Team',
      requested_at: existingCanc.requested_at || now,
      confirmed_by: confirmedBy,
      confirmed_at: now,
      logistics_action: 'CONFIRMED',
      logistics_notes: params.logisticsNotes || 'Shipment intercepted and confirmed cancelled by Logistics',
      audit_trail: [
        ...(existingCanc.audit_trail || []),
        {
          action: 'LOGISTICS_CONFIRMED_CANCELLATION',
          actor: confirmedBy,
          timestamp: now,
          notes: params.logisticsNotes
        }
      ]
    };

    const updatedExtra = {
      ...extra,
      cancellation: updatedCancellation,
      fulfillment_status: 'cancelled'
    };

    const { error: updateErr } = await supabase
      .from('sales_orders')
      .update({
        order_status: 'CANCELLED',
        dispatch_status: 'CANCELLED',
        extra_data: updatedExtra,
        updated_at: now
      })
      .eq('id', orderRow.id);

    if (updateErr) {
      throw new Error(`Failed to confirm cancellation: ${updateErr.message}`);
    }

    // Update Dexie
    try {
      const dexieOrder = await db.logistics_orders.where('orderId').equalsIgnoreCase(cleanId).first();
      if (dexieOrder) {
        await db.logistics_orders.update(dexieOrder.id!, {
          status: 'Cancelled',
          stage: 'trash',
          cancellationStatus: 'Completed',
          remarks: `Logistics Confirmed Cancellation: ${params.logisticsNotes || ''}`
        });
      }
    } catch (e) {
      // Dexie update fallback
    }

    window.dispatchEvent(new CustomEvent('velmora:website_sales_updated', { detail: { orderId: cleanId } }));
    window.dispatchEvent(new CustomEvent('velmora:logistics_order_updated', { detail: { orderId: cleanId } }));

    this.clearCache();
    return {
      success: true,
      message: `Logistics confirmed cancellation for Order #${cleanId}`
    };
  }

  // 3. Logistics Rejects Cancellation
  async rejectLogisticsCancellation(params: {
    orderId: string;
    rejectedBy?: string;
    rejectionReason: string;
  }): Promise<{ success: boolean; message: string }> {
    if (!params.rejectionReason || !params.rejectionReason.trim()) {
      throw new Error('A rejection reason is required when rejecting cancellation');
    }

    const cleanId = cleanOrderId(params.orderId);
    const rejectedBy = params.rejectedBy || 'Logistics Team';
    const now = new Date().toISOString();

    const { data: orderRow, error: fetchErr } = await supabase
      .from('sales_orders')
      .select('*')
      .eq('channel', 'WEBSITE')
      .or(`order_id.eq.${cleanId},order_id.eq.#${cleanId}`)
      .neq('order_status', 'DELETED')
      .single();

    if (fetchErr || !orderRow) {
      throw new Error(`Order #${cleanId} not found in database`);
    }

    const extra = orderRow.extra_data || {};
    const existingCanc = extra.cancellation || {};

    const updatedCancellation: OrderCancellationData = {
      ...existingCanc,
      status: 'REJECTED',
      logistics_action: 'REJECTED',
      logistics_notes: params.rejectionReason,
      audit_trail: [
        ...(existingCanc.audit_trail || []),
        {
          action: 'LOGISTICS_REJECTED_CANCELLATION',
          actor: rejectedBy,
          timestamp: now,
          reason: params.rejectionReason
        }
      ]
    };

    const updatedExtra = {
      ...extra,
      cancellation: updatedCancellation
    };

    const { error: updateErr } = await supabase
      .from('sales_orders')
      .update({
        extra_data: updatedExtra,
        updated_at: now
      })
      .eq('id', orderRow.id);

    if (updateErr) {
      throw new Error(`Failed to reject cancellation: ${updateErr.message}`);
    }

    // Update Dexie
    try {
      const dexieOrder = await db.logistics_orders.where('orderId').equalsIgnoreCase(cleanId).first();
      if (dexieOrder) {
        await db.logistics_orders.update(dexieOrder.id!, {
          cancellationStatus: 'Rejected',
          remarks: `Cancellation Rejected by Logistics: ${params.rejectionReason}`
        });
      }
    } catch (e) {
      // Dexie update fallback
    }

    window.dispatchEvent(new CustomEvent('velmora:website_sales_updated', { detail: { orderId: cleanId } }));
    window.dispatchEvent(new CustomEvent('velmora:logistics_order_updated', { detail: { orderId: cleanId } }));

    this.clearCache();
    return {
      success: true,
      message: `Cancellation rejected for Order #${cleanId}. Order remains in active workflow.`
    };
  }

}

export const websiteSalesService = new WebsiteSalesService();

// Automatically invalidate in-memory query caches on background sync & upload events
if (typeof window !== 'undefined') {
  window.addEventListener('velmora:website_sales_updated', () => websiteSalesService.clearCache());
  window.addEventListener('velmora:logistics_order_updated', () => websiteSalesService.clearCache());
  window.addEventListener('velmora:batch_deleted', () => websiteSalesService.clearCache());
}
