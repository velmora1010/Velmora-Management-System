import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../../lib/supabase';
import { CreditRule } from '../../utils/rules/CreditRuleEngine';
import { normalizePathLevel5Values } from '../../modules/finance/services/expenseCategoryPathUtils';

export const useCreditRules = () => {
  const [rules, setRules] = useState<CreditRule[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchRules = useCallback(async () => {
    setIsLoading(true);
    try {
      const { data, error } = await supabase
        .from('credit_rules')
        .select('*')
        .order('priority', { ascending: true })
        .order('created_at', { ascending: true });

      if (error) throw error;
      
      // Fix TS typing matching exactly
      const parsedData = (data || []).map(r => ({
        id: r.id,
        keyword: r.keyword,
        main_category: r.main_category,
        sub_category1: r.sub_category1,
        sub_category2: r.sub_category2,
        sub_category3: r.sub_category3 ?? null,
        sub_category3_values: normalizePathLevel5Values(r.sub_category3_values),
        source: r.source,
        payment_mode: r.payment_mode,
        priority: r.priority,
        is_active: r.is_active
      }));
      setRules(parsedData as any[]);
    } catch (e) {
      console.error('Failed to fetch credit rules:', e);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchRules();
  }, [fetchRules]);

  const saveRule = async (
    id: string | null,
    payload: Partial<CreditRule> & { is_active?: boolean }
  ): Promise<{ id: string }> => {
    const keyword = (payload.keyword || '').trim();
    const dbPayload = {
      keyword,
      main_category: payload.main_category || null,
      sub_category1: payload.sub_category1 || null,
      sub_category2: payload.sub_category2 || null,
      sub_category3: payload.sub_category3 || null,
      sub_category3_values: normalizePathLevel5Values(payload.sub_category3_values),
      source: payload.source || null,
      payment_mode: payload.payment_mode || null,
      priority: payload.priority ?? 100,
      is_active: payload.is_active ?? true
    };

    const { data, error } = id
      ? await supabase.from('credit_rules').update(dbPayload).eq('id', id).select('id').single()
      : await supabase.from('credit_rules').insert([dbPayload]).select('id').single();

    if (error) {
      if (error.code === '23505') {
        throw new Error(`A credit rule for keyword "${keyword}" already exists.`);
      }
      throw new Error(error.message || 'Failed to save credit rule.');
    }

    await fetchRules();
    return { id: data.id };
  };

  const deleteRule = async (id: string) => {
    const { error } = await supabase.from('credit_rules').delete().eq('id', id);
    if (error) {
      throw new Error(error.message || 'Failed to delete credit rule.');
    }
    await fetchRules();
  };

  const toggleRuleActive = async (id: string, currentStatus: boolean) => {
    const { error } = await supabase.from('credit_rules').update({ is_active: !currentStatus }).eq('id', id);
    if (error) {
      throw new Error(error.message || 'Failed to update credit rule status.');
    }
    await fetchRules();
  };

  return {
    rules,
    isLoading,
    fetchRules,
    saveRule,
    deleteRule,
    toggleRuleActive
  };
};
