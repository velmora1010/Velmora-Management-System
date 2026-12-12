import { useState, useRef } from 'react';
import { Plus, Trash2, Edit2, Power, PowerOff, Save, X, Loader2 } from 'lucide-react';
import { useCreditRules } from '../../hooks/finance/useCreditRules';
import { useCredits } from '../../hooks/finance/useCredits';
import { ConfirmModal } from '../../components/ui/ConfirmModal';
import { CreditRule } from '../../utils/rules/CreditRuleEngine';
import { CategoryPathSelector, validateCategoryPathHierarchy } from './components/CategoryPathSelector';
import { normalizePathLevel5Values, type ExpenseCategoryPath } from './services/expenseCategoryPathUtils';
import { formatCreditSubcategoryDisplay } from './services/creditCategoryUtils';
import type { CreditReevaluationSummary } from './services/creditReevaluationService';
import toast from 'react-hot-toast';

export const CreditRules = () => {
  const { rules, isLoading: rulesLoading, saveRule, deleteRule, toggleRuleActive } = useCreditRules();
  const { reprocessRuleById } = useCredits();

  const [isAdding, setIsAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [ruleToReprocess, setRuleToReprocess] = useState<{
    id: string;
    keyword: string;
    mode: 'created' | 'updated' | 'deactivated';
  } | null>(null);
  const [isReprocessing, setIsReprocessing] = useState(false);
  const isReprocessingRef = useRef(false);
  const [reprocessResult, setReprocessResult] = useState<(CreditReevaluationSummary & { keyword: string }) | null>(null);

  const [formData, setFormData] = useState<Partial<CreditRule & { is_active: boolean }>>({
    keyword: '',
    main_category: '',
    sub_category1: '',
    sub_category2: '',
    sub_category3: null,
    sub_category3_values: [],
    priority: 100,
    is_active: true
  });

  const [ruleToDelete, setRuleToDelete] = useState<string | null>(null);

  const categoryPathValue: ExpenseCategoryPath = {
    main_category: formData.main_category || '',
    sub_category1: formData.sub_category1 || '',
    sub_category2: formData.sub_category2 || null,
    sub_category3: formData.sub_category3 || null,
    sub_category3_values: normalizePathLevel5Values(formData.sub_category3_values),
  };

  const handleEdit = (rule: CreditRule & { is_active?: boolean }) => {
    setFormData({
      keyword: rule.keyword,
      main_category: rule.main_category || '',
      sub_category1: rule.sub_category1 || '',
      sub_category2: rule.sub_category2 || '',
      sub_category3: rule.sub_category3 || null,
      sub_category3_values: normalizePathLevel5Values(rule.sub_category3_values),
      priority: rule.priority,
      is_active: rule.is_active
    });
    setEditingId(rule.id);
    setIsAdding(false);
  };

  const handleAddNew = () => {
    setFormData({
      keyword: '',
      main_category: '',
      sub_category1: '',
      sub_category2: '',
      sub_category3: null,
      sub_category3_values: [],
      priority: 100,
      is_active: true
    });
    setIsAdding(true);
    setEditingId(null);
  };

  const handleSave = async () => {
    if (!formData.keyword?.trim()) {
      toast.error('Keyword is required');
      return;
    }
    if (categoryPathValue.main_category.trim()) {
      const check = validateCategoryPathHierarchy(categoryPathValue);
      if (!check.valid) {
        toast.error(check.error || 'Please select a valid category hierarchy.');
        return;
      }
    }
    try {
      const wasEditing = Boolean(editingId);
      const savedKeyword = formData.keyword.trim();
      const isRuleActive = formData.is_active !== false;
      const hasCategory = Boolean(categoryPathValue.main_category.trim());

      const { id: savedRuleId } = await saveRule(editingId, formData);
      toast.success('Rule saved successfully');
      setIsAdding(false);
      setEditingId(null);

      if (savedRuleId && isRuleActive && hasCategory) {
        setRuleToReprocess({
          id: savedRuleId,
          keyword: savedKeyword,
          mode: wasEditing ? 'updated' : 'created',
        });
      } else if (wasEditing && savedRuleId && !isRuleActive) {
        setRuleToReprocess({
          id: savedRuleId,
          keyword: savedKeyword,
          mode: 'deactivated',
        });
      }
    } catch (e: any) {
      toast.error(e.message || 'Failed to save rule');
    }
  };

  const executeReprocessRule = async () => {
    if (!ruleToReprocess || isReprocessingRef.current) return;
    isReprocessingRef.current = true;
    setIsReprocessing(true);
    try {
      const summary = await reprocessRuleById(ruleToReprocess.id);
      setReprocessResult({ keyword: ruleToReprocess.keyword, ...summary });
      if (summary.failed > 0) {
        toast.error(
          `Rule "${ruleToReprocess.keyword}": ${summary.updated} updated, ${summary.skipped} skipped, ${summary.failed} failed.`
        );
      } else {
        toast.success(
          `Rule "${ruleToReprocess.keyword}": ${summary.updated} updated, ${summary.skipped} skipped.`
        );
      }
      setRuleToReprocess(null);
    } catch (e: any) {
      toast.error(e.message || 'Failed to reprocess eligible credit transactions');
    } finally {
      isReprocessingRef.current = false;
      setIsReprocessing(false);
    }
  };

  const executeDelete = async () => {
    if (ruleToDelete) {
      try {
        await deleteRule(ruleToDelete);
        setRuleToDelete(null);
        toast.success('Rule deleted');
      } catch (e: any) {
        toast.error(e.message || 'Failed to delete rule');
      }
    }
  };

  if (rulesLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 fade-in">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-semibold text-main">Credit Automation Rules</h3>
          <p className="text-sm text-muted mt-1">Manage keywords that automatically categorize incoming credits.</p>
        </div>
        {!isAdding && !editingId && (
          <button 
            onClick={handleAddNew}
            className="flex items-center gap-2 bg-primary text-white px-4 py-2 rounded-lg text-sm font-medium shadow-md shadow-primary/20 hover:brightness-110 transition-all"
          >
            <Plus size={16} /> Add Rule
          </button>
        )}
      </div>

      {(isAdding || editingId) && (
        <div className="bg-card border border-border/50 rounded-xl p-5 shadow-sm fade-in">
          <h4 className="text-sm font-semibold text-primary uppercase tracking-wider mb-4">
            {isAdding ? 'Create New Rule' : 'Edit Rule'}
          </h4>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-muted uppercase tracking-wider">Keyword *</label>
              <input
                type="text"
                placeholder="E.g. FLIPKART"
                value={formData.keyword}
                onChange={e => setFormData({ ...formData, keyword: e.target.value })}
                className="w-full bg-background border border-border text-main text-sm rounded-lg px-3 py-2 focus:outline-none focus:border-primary"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[10px] font-bold text-muted uppercase tracking-wider">Priority (Lower = Higher)</label>
              <input
                type="number"
                value={formData.priority}
                onChange={e => setFormData({ ...formData, priority: parseInt(e.target.value) || 100 })}
                className="w-full bg-background border border-border text-main text-sm rounded-lg px-3 py-2 focus:outline-none focus:border-primary"
              />
            </div>
          </div>

          <div className="mb-4">
            <CategoryPathSelector
              value={categoryPathValue}
              onChange={(nextPath) =>
                setFormData(prev => ({
                  ...prev,
                  main_category: nextPath.main_category,
                  sub_category1: nextPath.sub_category1,
                  sub_category2: nextPath.sub_category2 ?? null,
                  sub_category3: nextPath.sub_category3 ?? null,
                  sub_category3_values: normalizePathLevel5Values(nextPath.sub_category3_values),
                }))
              }
              canRemove={false}
              showHeader={false}
              variant="form"
            />
          </div>

          <div className="flex items-center gap-2 pt-1 max-w-xs">
            <button
              onClick={handleSave}
              className="flex-1 flex items-center justify-center gap-2 bg-primary text-white py-2 rounded-lg text-sm font-medium shadow-md shadow-primary/20 hover:brightness-110 transition-all"
            >
              <Save size={16} /> Save
            </button>
            <button
              onClick={() => { setIsAdding(false); setEditingId(null); }}
              className="flex-1 flex items-center justify-center gap-2 bg-background border border-border text-main py-2 rounded-lg text-sm font-medium hover:bg-black/5 dark:hover:bg-white/5 transition-all"
            >
              <X size={16} /> Cancel
            </button>
          </div>
        </div>
      )}

      {rules.length === 0 && !isAdding && (
        <div className="flex flex-col items-center justify-center p-12 text-center bg-card rounded-2xl border border-border/50 shadow-sm">
           <div className="w-16 h-16 bg-primary/10 text-primary rounded-2xl flex items-center justify-center text-3xl mb-4">
             🤖
           </div>
           <h3 className="text-xl font-semibold text-main mb-2">No rules found</h3>
           <p className="text-muted max-w-md mb-6">
             Create rules to automatically categorize credit transactions based on their descriptions.
           </p>
           <button 
             onClick={handleAddNew}
             className="flex items-center gap-2 bg-primary text-white px-5 py-2.5 rounded-xl text-sm font-bold shadow-md shadow-primary/20 hover:brightness-110 transition-all"
           >
             <Plus size={18} /> Create First Rule
           </button>
        </div>
      )}

      {rules.length > 0 && (
        <div className="bg-card border border-border/50 rounded-2xl shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-border/50 bg-background/50">
                  <th className="py-3 px-4 text-xs font-bold text-muted uppercase tracking-wider">Priority</th>
                  <th className="py-3 px-4 text-xs font-bold text-muted uppercase tracking-wider">Keyword</th>
                  <th className="py-3 px-4 text-xs font-bold text-muted uppercase tracking-wider">Mapping</th>
                  <th className="py-3 px-4 text-xs font-bold text-muted uppercase tracking-wider">Status</th>
                  <th className="py-3 px-4 text-xs font-bold text-muted uppercase tracking-wider text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule: any) => (
                  <tr key={rule.id} className="border-b border-border/10 hover:bg-white/5 transition-colors">
                    <td className="py-3 px-4">
                      <span className="text-xs font-mono font-medium bg-background px-2 py-1 rounded text-muted border border-border/50">
                        {rule.priority}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <span className="font-semibold text-main">{rule.keyword}</span>
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex flex-col">
                        <span className="text-sm font-medium text-main">{rule.main_category || <span className="text-muted italic">Uncategorized</span>}</span>
                        {(rule.sub_category1 || rule.sub_category2 || rule.sub_category3 || (rule.sub_category3_values && rule.sub_category3_values.length > 0)) && (
                          <span className="text-xs text-muted mt-0.5">
                            {formatCreditSubcategoryDisplay(rule)}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-4">
                      <span className={`px-2 py-1 text-[10px] font-bold uppercase tracking-wider rounded-md border ${
                        rule.is_active 
                          ? 'bg-green-500/10 text-green-500 border-green-500/20' 
                          : 'bg-red-500/10 text-red-500 border-red-500/20'
                      }`}>
                        {rule.is_active ? 'Active' : 'Disabled'}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-2">
                        <button 
                          onClick={async () => {
                            try {
                              await toggleRuleActive(rule.id, rule.is_active);
                              if (rule.is_active) {
                                setRuleToReprocess({
                                  id: rule.id,
                                  keyword: rule.keyword,
                                  mode: 'deactivated',
                                });
                              } else if (rule.main_category) {
                                setRuleToReprocess({
                                  id: rule.id,
                                  keyword: rule.keyword,
                                  mode: 'updated',
                                });
                              }
                            } catch (e: any) {
                              toast.error(e.message || 'Failed to update rule status');
                            }
                          }}
                          title={rule.is_active ? "Disable Rule" : "Enable Rule"}
                          className={`p-1.5 rounded-md transition-colors ${
                            rule.is_active 
                              ? 'text-muted hover:text-orange-400 hover:bg-orange-400/10' 
                              : 'text-muted hover:text-green-400 hover:bg-green-400/10'
                          }`}
                        >
                          {rule.is_active ? <PowerOff size={16} /> : <Power size={16} />}
                        </button>
                        <button 
                          onClick={() => handleEdit(rule)}
                          title="Edit Rule"
                          className="p-1.5 text-muted hover:text-primary rounded-md hover:bg-primary/10 transition-colors"
                        >
                          <Edit2 size={16} />
                        </button>
                        <button 
                          onClick={() => { setRuleToDelete(rule.id); }}
                          title="Delete Rule"
                          className="p-1.5 text-muted hover:text-red-500 rounded-md hover:bg-red-500/10 transition-colors"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={!!ruleToDelete}
        title="Delete Rule"
        message="Are you sure you want to delete this credit rule? This cannot be undone."
        confirmText="Delete"
        onConfirm={executeDelete}
        onClose={() => setRuleToDelete(null)}
      />

      {isReprocessing && (
        <div className="flex items-center gap-2 p-3 rounded-xl bg-purple-500/10 border border-purple-500/30 text-xs text-purple-200">
          <Loader2 size={14} className="animate-spin text-purple-400" />
          <span>Applying updated rule to eligible Credit transactions...</span>
        </div>
      )}

      {reprocessResult && (
        <div className="flex items-start justify-between gap-3 p-3.5 rounded-xl bg-slate-800/80 border border-slate-700/80 text-xs text-slate-200">
          <div className="space-y-1.5">
            <div>
              <span className="font-semibold text-white">Reprocessing summary for "{reprocessResult.keyword}": </span>
              <span>
                Eligible: <strong>{reprocessResult.totalEligible}</strong> · Updated:{' '}
                <strong className="text-emerald-400">{reprocessResult.updated}</strong> · Skipped:{' '}
                <strong className="text-slate-300">{reprocessResult.skipped}</strong> · Failed:{' '}
                <strong className={reprocessResult.failed > 0 ? 'text-rose-400' : 'text-slate-300'}>
                  {reprocessResult.failed}
                </strong>
              </span>
            </div>
            {reprocessResult.failures.length > 0 && (
              <div className="text-rose-300/90 space-y-0.5">
                {Object.entries(
                  reprocessResult.failures.reduce<Record<string, number>>((acc, f) => {
                    acc[f.error] = (acc[f.error] || 0) + 1;
                    return acc;
                  }, {})
                ).map(([errMsg, count]) => (
                  <div key={errMsg}>
                    • {errMsg} ({count} {count === 1 ? 'record' : 'records'})
                  </div>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setReprocessResult(null)}
            className="text-slate-400 hover:text-white p-1"
            title="Dismiss summary"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <ConfirmModal
        isOpen={!!ruleToReprocess}
        title={
          ruleToReprocess?.mode === 'created'
            ? 'Apply New Rule to Existing Credits?'
            : ruleToReprocess?.mode === 'deactivated'
              ? 'Re-evaluate Credits Matched by Deactivated Rule?'
              : 'Apply Updated Rule to Existing Credits?'
        }
        message={
          ruleToReprocess
            ? ruleToReprocess.mode === 'deactivated'
              ? `Rule "${ruleToReprocess.keyword}" was deactivated. Re-evaluate eligible credits previously matched by this rule against remaining active rules (or reset to Uncategorized)? Manually edited and unknown-provenance historical transactions will NOT be overwritten.`
              : `Do you want to apply the ${ruleToReprocess.mode === 'created' ? 'new' : 'updated'} rule for "${ruleToReprocess.keyword}" to eligible existing Credit transactions? Manually edited and unknown-provenance historical transactions will NOT be overwritten.`
            : ''
        }
        confirmText={
          isReprocessing
            ? 'Applying...'
            : ruleToReprocess?.mode === 'deactivated'
              ? 'Re-evaluate Matched Credits'
              : 'Apply to Eligible Credits'
        }
        onConfirm={executeReprocessRule}
        onClose={() => {
          if (!isReprocessing) setRuleToReprocess(null);
        }}
      />
    </div>
  );
};
