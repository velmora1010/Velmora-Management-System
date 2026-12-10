import { useEffect, useCallback, useContext, useSyncExternalStore } from 'react';
import { supabase } from '../../lib/supabase';
import { AuthContext } from '../../contexts/AuthContext';
import { SUPABASE_TABLES } from '../../config/supabaseTables';
import { logActivity } from '../../services/activityService';
import { sharedBillStore } from '../../modules/finance/services/financeSharedStore';

export interface FinanceBill {
  id?: string;
  main_category: string | null;
  sub_category1: string | null;
  sub_category2: string | null;
  sub_category3: string | null;
  sub_category3_values: string[] | null;
  amount: number | null;
  due_date: string | null;
  billing_cycle: string | null;
  payment_type: string | null;
  mode_of_pay: string | null;
  account: string | null;
  email: string | null;
  notes: string | null;
  bill_status: string | null;
  status?: string;
  created_at?: string;
}

export interface UseBillsOptions {
  autoFetch?: boolean;
}

const fetchBillsFromDb = async (): Promise<FinanceBill[]> => {
  console.log('Loading', SUPABASE_TABLES.financeBills, '...');
  let { data: fetchResult, error: fetchError } = await supabase
    .from(SUPABASE_TABLES.financeBills)
    .select('*')
    .eq('status', 'active')
    .order('created_at', { ascending: false });

  // Fallback if status column doesn't exist
  if (fetchError && fetchError.code === '42703') {
    const retry = await supabase
      .from(SUPABASE_TABLES.financeBills)
      .select('*')
      .order('created_at', { ascending: false });
    fetchResult = retry.data;
    fetchError = retry.error;
  }

  console.log('Loaded table:', SUPABASE_TABLES.financeBills, fetchResult?.length, fetchError);

  if (fetchError) {
    console.error('finance_bills_rows fetch error:', fetchError.message);
    throw fetchError;
  }

  return (fetchResult || []).filter(b => b.status !== 'archived');
};

export const useBills = (options: UseBillsOptions = {}) => {
  const autoFetch = options.autoFetch ?? true;
  const auth = useContext(AuthContext);
  const authUserId = auth?.user?.id ?? null;

  const snapshot = useSyncExternalStore(
    sharedBillStore.subscribe,
    sharedBillStore.getSnapshot,
    sharedBillStore.getSnapshot
  );

  const bills = snapshot.bills;
  const isLoading = snapshot.isLoading || (autoFetch && !snapshot.billsLoaded && !snapshot.error);
  const error = snapshot.error;
  const setBills = sharedBillStore.updateBills;

  const fetchBills = useCallback(async (force: boolean = false) => {
    await sharedBillStore.loadBills(fetchBillsFromDb, force);
  }, []);

  useEffect(() => {
    sharedBillStore.syncAuthUser(authUserId);
    if (!autoFetch) return;
    void fetchBills(false);
  }, [authUserId, autoFetch, fetchBills]);

  const refreshBills = useCallback(async () => {
    await fetchBills(true);
  }, [fetchBills]);

  const addBill = async (billData: FinanceBill) => {
    try {
      const payload = { ...billData, status: 'active' };
      console.log("Bill Payload", payload);

      const { data, error } = await supabase
        .from(SUPABASE_TABLES.financeBills)
        .insert([payload])
        .select()
        .single();
        
      console.log(error);
      console.log(data);

      if (error) {
        throw new Error(`${error.message} - ${error.details}`);
      }

      setBills(prev => [data, ...prev]);

      // Non-blocking activity logging
      logActivity(
        'Finance',
        'Bill Added',
        `Bill of ₹${data.amount || billData.amount} was added under category "${data.main_category || billData.main_category}".`
      );

      return { success: true, data };
    } catch (e: unknown) {
      console.error('Failed to add bill:', e);
      return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
    }
  };

  const updateBill = async (id: string, updates: Partial<FinanceBill>) => {
    try {
      const { data, error } = await supabase
        .from(SUPABASE_TABLES.financeBills)
        .update(updates)
        .eq('id', id)
        .select()
        .single();

      // Fallback for missing bill_status column
      if (error && error.code === '42703' && error.message.includes('bill_status')) {
        const retryUpdates = { ...updates };
        delete retryUpdates.bill_status;
        const retry = await supabase
          .from(SUPABASE_TABLES.financeBills)
          .update(retryUpdates)
          .eq('id', id)
          .select()
          .single();
        if (retry.error) throw retry.error;
        setBills(prev => prev.map(b => b.id === id ? retry.data : b));
        return { success: true, data: retry.data };
      }

      if (error) throw error;
      setBills(prev => prev.map(b => b.id === id ? data : b));
      return { success: true, data };
    } catch (e: unknown) {
      console.error('Failed to update bill:', e);
      return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
    }
  };

  const archiveBill = async (id: string) => {
    return updateBill(id, { status: 'archived' });
  };

  return {
    bills,
    isLoading,
    error,
    refreshBills,
    addBill,
    updateBill,
    archiveBill
  };
};
