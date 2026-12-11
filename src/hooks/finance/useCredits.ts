import { useEffect, useCallback, useContext, useSyncExternalStore } from 'react';
import { supabase } from '../../lib/supabase';
import { AuthContext } from '../../contexts/AuthContext';
import { SUPABASE_TABLES } from '../../config/supabaseTables';
import { fetchAllPaginated } from '../../modules/finance/services/supabasePaginationUtils';
import { sharedCreditStore } from '../../modules/finance/services/financeSharedStore';
import { normalizeCreditCategoryFields } from '../../modules/finance/services/creditCategoryUtils';
import { normalizePathLevel5Values } from '../../modules/finance/services/expenseCategoryPathUtils';
import { reprocessCreditRule, type CreditReevaluationSummary } from '../../modules/finance/services/creditReevaluationService';

export type CreditCategorizationSource = 'unassigned' | 'auto_rule' | 'manual' | 'unknown';

export interface FinanceCredit {
  id?: string;
  main_category: string | null;
  sub_category1: string | null;
  sub_category2: string | null;
  sub_category3?: string | null;
  sub_category3_values?: string[];
  amount: number | null;
  source: string | null;
  payment_mode: string | null;
  bank_account: string | null;
  notes: string | null;
  status?: string;
  manually_edited?: boolean;
  categorization_source?: CreditCategorizationSource;
  matched_rule_id?: string | null;
  created_at?: string;
  import_batch_id?: string | null;
  import_file_name?: string | null;
  import_status?: string | null;
  sequence?: number;
  transaction_date?: string | null;
  posted_datetime?: string | null;
}

export interface CreditImport {
  id: string;
  batch_id: string;
  file_name: string;
  file_hash: string;
  import_status: string;
  transaction_count: number;
  created_at: string;
}

export interface UseCreditsOptions {
  autoFetch?: boolean;
}

const fetchCreditsFromDb = async (): Promise<FinanceCredit[]> => {
  console.log('Loading', SUPABASE_TABLES.creditsRow, '...');
  let fetchResult: any[] = [];
  try {
    fetchResult = await fetchAllPaginated((from, to) =>
      supabase
        .from(SUPABASE_TABLES.creditsRow)
        .select('*')
        .eq('status', 'active')
        .order('transaction_date', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to)
    );
  } catch (fetchErr: any) {
    if (fetchErr?.code === '42703') {
      fetchResult = await fetchAllPaginated((from, to) =>
        supabase
          .from(SUPABASE_TABLES.creditsRow)
          .select('*')
          .order('transaction_date', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to)
      );
    } else {
      console.error('credits_row fetch error:', fetchErr?.message);
      throw fetchErr;
    }
  }

  return fetchResult
    .filter(e => e.status !== 'archived')
    .map(e => normalizeCreditCategoryFields(e));
};

const fetchCreditImportsFromDb = async (): Promise<CreditImport[]> => {
  const { data, error: fetchError } = await supabase
    .from(SUPABASE_TABLES.creditImports)
    .select('*')
    .neq('import_status', 'archived')
    .order('created_at', { ascending: false });

  if (fetchError) {
    const retry = await supabase
      .from(SUPABASE_TABLES.creditImports)
      .select('*')
      .order('created_at', { ascending: false });
    if (retry.error) throw retry.error;
    return (retry.data || []).filter((i: any) => i.import_status !== 'archived');
  }
  return (data || []).filter((i: any) => i.import_status !== 'archived');
};

export const useCredits = (options: UseCreditsOptions = {}) => {
  const autoFetch = options.autoFetch ?? true;
  const auth = useContext(AuthContext);
  const authUserId = auth?.user?.id ?? null;

  const snapshot = useSyncExternalStore(
    sharedCreditStore.subscribe,
    sharedCreditStore.getSnapshot,
    sharedCreditStore.getSnapshot
  );

  const credits = snapshot.credits;
  const imports = snapshot.imports;
  const isLoading = snapshot.isLoading || (autoFetch && !snapshot.creditsLoaded && !snapshot.error);
  const isLoadingImports = snapshot.isLoadingImports;
  const error = snapshot.error;
  const setCredits = sharedCreditStore.updateCredits;

  const fetchCredits = useCallback(async (force: boolean = false) => {
    await sharedCreditStore.loadCredits(fetchCreditsFromDb, force);
  }, []);

  useEffect(() => {
    sharedCreditStore.syncAuthUser(authUserId);
    if (!autoFetch) return;
    void fetchCredits(false);
  }, [authUserId, autoFetch, fetchCredits]);

  const refreshCredits = useCallback(async () => {
    await fetchCredits(true);
  }, [fetchCredits]);

  const fetchImports = useCallback(async (force: boolean = true) => {
    try {
      await sharedCreditStore.loadImports(fetchCreditImportsFromDb, force);
    } catch (e: unknown) {
      console.error('Failed to load credit imports:', e);
    }
  }, []);

  useEffect(() => {
    if (!autoFetch) return;
    void sharedCreditStore.loadImports(fetchCreditImportsFromDb, false).catch((e: unknown) => {
      console.error('Failed to load credit imports:', e);
    });
  }, [authUserId, autoFetch]);

  const uploadBatch = async (
    file_name: string,
    file_hash: string,
    creditsData: FinanceCredit[]
  ) => {
    try {
      const batch_id = `batch_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      const trackingRecord = {
        batch_id,
        file_name,
        file_hash,
        transaction_count: creditsData.length,
        import_status: 'completed'
      };

      const { error: importError } = await supabase
        .from(SUPABASE_TABLES.creditImports)
        .insert([trackingRecord]);

      if (importError) throw importError;

      const rowsToInsert = creditsData.map(cred => {
        const categorizationSource: CreditCategorizationSource = cred.categorization_source ?? 'unknown';
        return {
          ...cred,
          manually_edited: cred.manually_edited ?? false,
          categorization_source: categorizationSource,
          matched_rule_id: categorizationSource === 'auto_rule' ? (cred.matched_rule_id ?? null) : null,
          status: 'active',
          import_batch_id: batch_id,
          import_file_name: file_name,
          import_status: 'Imported'
        };
      });

      const { error: insertError } = await supabase
        .from(SUPABASE_TABLES.creditsRow)
        .insert(rowsToInsert);

      if (insertError) throw insertError;

      await fetchImports();
      await fetchCredits();
      return { success: true, batch_id };
    } catch (e: unknown) {
      console.error('Failed to upload batch:', e);
      return { success: false, error: (e as any)?.message || 'Unknown error' };
    }
  };

  const deleteBatch = async (batch_id: string): Promise<{ success: boolean; error?: string }> => {
    try {
      // 1. Soft-delete the import tracking record by setting import_status = 'archived'
      const { error: updateImportError } = await supabase
        .from(SUPABASE_TABLES.creditImports)
        .update({ import_status: 'archived' })
        .eq('batch_id', batch_id);

      if (updateImportError) throw updateImportError;

      // 2. Also archive associated credit transactions so they don't remain active in View Credit
      const { error: updateCreditsError } = await supabase
        .from(SUPABASE_TABLES.creditsRow)
        .update({ status: 'archived' })
        .eq('import_batch_id', batch_id);

      if (updateCreditsError) {
        console.warn('Could not archive associated credit rows:', updateCreditsError);
      }

      await fetchImports();
      await fetchCredits();
      return { success: true };
    } catch (e: unknown) {
      console.error('Failed to delete/archive batch:', e);
      return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
    }
  };

  const updateCredit = async (id: string, updates: Partial<FinanceCredit>) => {
    try {
      const sanitizedUpdates: Partial<FinanceCredit> = {
        ...updates,
        ...(updates.sub_category3_values !== undefined
          ? { sub_category3_values: normalizePathLevel5Values(updates.sub_category3_values) }
          : {}),
      };
      console.log('Credit Update Payload', sanitizedUpdates);
      const { data, error } = await supabase
        .from(SUPABASE_TABLES.creditsRow)
        .update(sanitizedUpdates)
        .eq('id', id)
        .select()
        .single();

      if (error) {
        throw new Error(`${error.message} - ${error.details}`);
      }

      const normalized = normalizeCreditCategoryFields(data);
      setCredits(prev => prev.map(c => c.id === id ? normalized : c));
      return { success: true, data: normalized };
    } catch (e: unknown) {
      console.error('Failed to update credit:', e);
      return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
    }
  };

  const archiveCredit = async (id: string) => {
    return updateCredit(id, { status: 'archived' });
  };

  const reprocessRules = async () => {
    try {
      const { CreditRuleEngine } = await import('../../utils/rules/CreditRuleEngine');
      const rules = await CreditRuleEngine.fetchActiveRules();

      const uncategorized = credits.filter(c => !c.main_category || c.main_category === 'Uncategorized');
      if (uncategorized.length === 0) return { success: true, processed: 0, matched: 0, remaining: 0 };

      let matchedCount = 0;
      const promises: Promise<any>[] = [];

      for (const credit of uncategorized) {
        // Convert to expected shape for engine
        const tempTx: any = {
          notes: credit.notes,
          main_category: credit.main_category,
          sub_category1: credit.sub_category1,
          sub_category2: credit.sub_category2,
          sub_category3: credit.sub_category3 ?? null,
          sub_category3_values: normalizePathLevel5Values(credit.sub_category3_values),
          source: credit.source,
          payment_mode: credit.payment_mode
        };

        const applied = CreditRuleEngine.applyCreditRules(tempTx, rules);

        // If it got categorized
        if (applied.main_category && applied.main_category !== 'Uncategorized') {
          matchedCount++;
          // Wait for all to finish parallelly below
          promises.push(supabase
            .from(SUPABASE_TABLES.creditsRow)
            .update({
              main_category: applied.main_category,
              sub_category1: applied.sub_category1 ?? null,
              sub_category2: applied.sub_category2 ?? null,
              sub_category3: applied.sub_category3 ?? null,
              sub_category3_values: normalizePathLevel5Values(applied.sub_category3_values),
              source: applied.source,
              payment_mode: applied.payment_mode
            })
            .eq('id', credit.id) as any
          );
        }
      }

      if (promises.length > 0) {
        await Promise.all(promises);
        await fetchCredits(true);
      }

      return {
        success: true,
        processed: uncategorized.length,
        matched: matchedCount,
        remaining: uncategorized.length - matchedCount
      };
    } catch (e: unknown) {
      console.error('Failed to reprocess rules:', e);
      return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
    }
  };

  const reprocessRuleById = useCallback(async (ruleId: string): Promise<CreditReevaluationSummary> => {
    const summary = await reprocessCreditRule(credits, ruleId);
    if (summary.updated > 0) {
      await fetchCredits(true);
    }
    return summary;
  }, [credits, fetchCredits]);

  return {
    credits,
    imports,
    isLoading,
    isLoadingImports,
    error,
    refreshCredits,
    fetchImports,
    uploadBatch,
    deleteBatch,
    updateCredit,
    archiveCredit,
    reprocessRules,
    reprocessRuleById
  };
};
