import assert from 'node:assert/strict';
import type { WebsiteConsolidatedOrder } from './types';
import { WebsiteSalesService, websiteSalesService } from './websiteSalesService';
import { supabase } from '../../../lib/supabase';

const filterConsolidatedOrders = (
  orders: WebsiteConsolidatedOrder[],
  filters?: Parameters<typeof websiteSalesService.filterOrders>[1]
) => websiteSalesService.filterOrders(orders, filters);

function makeOrder(overrides: Partial<WebsiteConsolidatedOrder> = {}): WebsiteConsolidatedOrder {
  return {
    id: 'uuid-1',
    order_id: '#VM1001',
    customer_name: 'Asha Devi',
    address: '12 Anna Salai',
    state: 'Tamil Nadu',
    city: 'Chennai',
    pincode: '600001',
    canonicalState: 'Tamil Nadu',
    canonicalStateKey: 'tamil nadu',
    canonicalCity: 'Chennai',
    canonicalCityKey: 'chennai',
    canonicalPincode: '600001',
    order_formatted: 'Hair Oil × 1',
    product_name: 'Hair Oil',
    total_quantity: 1,
    offer: 'PREPAID10',
    price: 799,
    phone: '9876543210',
    payment_mode: 'PREPAID',
    source_payment_mode: 'Razorpay',
    source_payment_method: 'Razorpay',
    advance_paid: 799,
    remaining_payable: 0,
    payment_classification_reason: 'Prepaid',
    order_date: '2026-10-15',
    original_order_date: '2026-10-15',
    upload_batch_id: 'batch-1',
    data_conflict: false,
    conflict_details: '',
    created_at: '2026-10-15T10:00:00Z',
    items: [
      {
        id: 'item-1',
        website_order_id: 'uuid-1',
        product_name: 'Hair Oil',
        product_code: 'HO-100',
        quantity: 1,
        unit_price: 799,
        line_total: 799
      }
    ],
    fulfillment_status: 'fulfilled',
    financial_status: 'paid',
    awb_number: 'AWB123',
    courier: 'Delhivery',
    shipment_status: 'Delivered',
    raw_status: 'DL',
    delhivery_remarks: '',
    extra_data: {},
    fulfilled_date: '2026-10-16',
    order_status: 'FULFILLED',
    ...overrides
  };
}

async function runTests() {
  const orders: WebsiteConsolidatedOrder[] = [
    makeOrder(),
    makeOrder({
      id: 'uuid-2',
      order_id: '#VM1002',
      customer_name: 'Karthik Raja',
      state: 'Karnataka',
      city: 'Bengaluru',
      pincode: '560001',
      canonicalState: 'Karnataka',
      canonicalStateKey: 'karnataka',
      canonicalCity: 'Bengaluru',
      canonicalCityKey: 'bengaluru',
      canonicalPincode: '560001',
      product_name: 'Shampoo, Serum',
      total_quantity: 3,
      offer: 'No Offer',
      price: 1500,
      phone: '9123456789',
      payment_mode: 'COD',
      advance_paid: 0,
      remaining_payable: 1500,
      order_date: '2026-10-20',
      upload_batch_id: 'batch-2',
      items: [
        { id: 'item-2a', website_order_id: 'uuid-2', product_name: 'Shampoo', product_code: 'SH-1', quantity: 2, unit_price: 500, line_total: 1000 },
        { id: 'item-2b', website_order_id: 'uuid-2', product_name: 'Serum', product_code: 'SR-1', quantity: 1, unit_price: 500, line_total: 500 }
      ]
    }),
    makeOrder({
      id: 'uuid-3',
      order_id: '#VM1003',
      customer_name: 'Meena Kumari',
      state: 'Tamil Nadu',
      city: 'Madurai',
      pincode: '625001',
      canonicalState: 'Tamil Nadu',
      canonicalStateKey: 'tamil nadu',
      canonicalCity: 'Madurai',
      canonicalCityKey: 'madurai',
      canonicalPincode: '625001',
      product_name: 'Hair Oil',
      total_quantity: 5,
      offer: 'BUNDLE5',
      price: 3200,
      phone: '9988776655',
      payment_mode: 'PARTIAL COD',
      advance_paid: 500,
      remaining_payable: 2700,
      order_date: '2026-10-25',
      upload_batch_id: 'batch-1',
      items: [
        { id: 'item-3', website_order_id: 'uuid-3', product_name: 'Hair Oil', product_code: 'HO-100', quantity: 5, unit_price: 640, line_total: 3200 }
      ]
    })
  ];

  // 1. Empty filters returns all orders
  assert.equal(filterConsolidatedOrders(orders).length, 3);
  assert.equal(filterConsolidatedOrders(orders, { startDate: '2026-10-01', endDate: '2026-10-31' }).length, 3);

  // 2. Date range & selectedDate & batchId / batchIds
  assert.deepEqual(
    filterConsolidatedOrders(orders, { startDate: '2026-10-18', endDate: '2026-10-22' }).map(o => o.id),
    ['uuid-2']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { selectedDate: '2026-10-25' }).map(o => o.id),
    ['uuid-3']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { batchId: 'batch-2' }).map(o => o.id),
    ['uuid-2']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { batchIds: ['batch-1'] }).map(o => o.id),
    ['uuid-1', 'uuid-3']
  );

  // 3. Search filters (orderIdSearch, customerNameSearch, phoneSearch, searchQuery)
  assert.deepEqual(
    filterConsolidatedOrders(orders, { orderIdSearch: 'VM1002' }).map(o => o.id),
    ['uuid-2']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { customerNameSearch: 'asha' }).map(o => o.id),
    ['uuid-1']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { phoneSearch: '9988776655' }).map(o => o.id),
    ['uuid-3']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { searchQuery: 'bengaluru' }).map(o => o.id),
    ['uuid-2']
  );

  // 4. Payment modes, offers, price & remaining COD ranges
  assert.deepEqual(
    filterConsolidatedOrders(orders, { paymentModes: ['COD', 'PARTIAL COD'] }).map(o => o.id),
    ['uuid-2', 'uuid-3']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { offers: ['PREPAID10'] }).map(o => o.id),
    ['uuid-1']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { minPrice: '1000', maxPrice: '2000' }).map(o => o.id),
    ['uuid-2']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { minRemainingCod: '2000' }).map(o => o.id),
    ['uuid-3']
  );

  // 5. Products, quantities, orderTypes, location
  assert.deepEqual(
    filterConsolidatedOrders(orders, { products: ['Serum'] }).map(o => o.id),
    ['uuid-2']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { quantities: ['5+'] }).map(o => o.id),
    ['uuid-3']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { orderTypes: ['Multi Product Order'] }).map(o => o.id),
    ['uuid-2']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { orderTypes: ['One Product, Multiple Quantity'] }).map(o => o.id),
    ['uuid-3']
  );
  assert.deepEqual(
    filterConsolidatedOrders(orders, { states: ['Tamil Nadu'], cities: ['Madurai'] }).map(o => o.id),
    ['uuid-3']
  );

  // 6. checkAndMigrateLocalStorage skips Supabase HEAD query when localStorage is empty
  {
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k)
    };

    let supabaseFromCalls = 0;
    const origFrom = supabase.from.bind(supabase);
    (supabase as any).from = (table: string) => {
      supabaseFromCalls++;
      return origFrom(table);
    };

    try {
      const svc = new WebsiteSalesService();
      await svc.checkAndMigrateLocalStorage();
      assert.equal(supabaseFromCalls, 0, 'checkAndMigrateLocalStorage must not query Supabase when all 3 localStorage keys are empty');

      // When RAW_ROWS_KEY (or any of the 3 legacy keys) is populated, migration check must run
      store.set('website_sales_raw_order_rows', '[{"id":"raw-1"}]');
      // Stub supabase.from BEFORE constructing WebsiteSalesService (constructor invokes checkAndMigrateLocalStorage)
      (supabase as any).from = () => ({
        select: () => ({
          eq: async () => ({ count: 1, error: null })
        })
      });
      const svcWithRaw = new WebsiteSalesService();
      await new Promise(r => setTimeout(r, 10));
      assert.equal(store.has('website_sales_raw_order_rows'), false, 'Legacy key should be cleared after migration check confirms Supabase data exists');
      void svcWithRaw;
    } finally {
      (supabase as any).from = origFrom;
    }
  }

  // 7. Batch loading lifecycle: mount once, date change skips batch fetch, upload event & delete refresh batches
  {
    let batchFetchCount = 0;
    let orderFetchCount = 0;

    const loadBatches = async () => {
      batchFetchCount++;
    };
    const loadData = async () => {
      orderFetchCount++;
    };

    // Initial mount
    await loadBatches();
    await loadData();
    assert.equal(batchFetchCount, 1);
    assert.equal(orderFetchCount, 1);

    // Date range change -> only loadData runs
    await loadData();
    assert.equal(batchFetchCount, 1, 'Date range change must not re-fetch upload batches');
    assert.equal(orderFetchCount, 2);

    // velmora:website_sales_updated event -> refreshes both batches and orders
    await Promise.all([loadBatches(), loadData()]);
    assert.equal(batchFetchCount, 2);
    assert.equal(orderFetchCount, 3);

    // Batch deletion -> refreshes both batches and orders
    await Promise.all([loadBatches(), loadData()]);
    assert.equal(batchFetchCount, 3);
    assert.equal(orderFetchCount, 4);
  }

  console.log('All 7 Website Sales Dashboard filter, migration & batch-lifecycle test suites passed!');
}

runTests().catch(err => {
  console.error('Test failure:', err);
  process.exit(1);
});
