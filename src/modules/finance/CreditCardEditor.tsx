import { useState } from 'react';
import { useCredits, type FinanceCredit } from '../../hooks/finance/useCredits';
import { supabase } from '../../lib/supabase';
import { CategoryPathSelector, validateCategoryPathHierarchy } from './components/CategoryPathSelector';
import { type ExpenseCategoryPath, normalizePathLevel5Values } from './services/expenseCategoryPathUtils';
import {
  isSameCreditRuleMapping,
  serializeCreditCategoryPath,
  toCreditCategoryPathState,
} from './services/creditCategoryUtils';
import toast from 'react-hot-toast';

interface CreditCardEditorProps {
  credit: FinanceCredit;
  formId: string;
  onClose: () => void;
  onSuccess: () => void;
}

const suggestKeyword = (notes: string | null | undefined): string => {
  if (!notes) return '';
  const parts = notes.toLowerCase().split(/[\/\-\s]+/);
  const ignored = new Set([
    'mmt', 'imps', 'neft', 'rtgs', 'upi', 'rev', 'pos', 'inf', 'vin', 'bil',
    'trf', 'min', 'cr', 'dr', 'to', 'from', 'by', 'transfer', 'payment', 'bank', 'net', 'ach', 'deposit'
  ]);

  for (const part of parts) {
    const cleaned = part.replace(/[^a-z0-9]/g, '');
    if (!cleaned) continue;
    if (/^\d+$/.test(cleaned)) continue;
    if (ignored.has(cleaned)) continue;
    if (/\d/.test(cleaned) && cleaned.length > 8) continue;
    return cleaned;
  }
  return '';
};

export const CreditCardEditor = ({ credit, formId, onClose, onSuccess }: CreditCardEditorProps) => {
  const { updateCredit } = useCredits({ autoFetch: false });
  const [error, setError] = useState<string | null>(null);

  const [saveAsRule, setSaveAsRule] = useState(false);
  const [ruleKeyword, setRuleKeyword] = useState(() => suggestKeyword(credit.notes));

  // Form State
  const [formData, setFormData] = useState<Partial<FinanceCredit>>({
    amount: credit.amount,
    payment_mode: credit.payment_mode || '',
    bank_account: credit.bank_account || '',
    source: credit.source || '',
    notes: credit.notes || '',
  });

  // Hierarchy State (5-level single path)
  const [categoryPath, setCategoryPath] = useState<ExpenseCategoryPath>(() =>
    toCreditCategoryPathState(credit)
  );

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: name === 'amount' ? (value ? Number(value) : null) : value
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.amount) {
      setError('Please provide an Amount.');
      return;
    }

    if (categoryPath.main_category.trim()) {
      const check = validateCategoryPathHierarchy(categoryPath);
      if (!check.valid) {
        setError(check.error || 'Please select a valid category hierarchy.');
        return;
      }
    }

    if (saveAsRule && !ruleKeyword.trim()) {
      setError('Please specify a keyword for the automation rule.');
      return;
    }

    setError(null);

    const categoryPayload = serializeCreditCategoryPath(categoryPath, credit.main_category);
    const payload = {
      ...formData,
      ...categoryPayload,
      manually_edited: true,
      categorization_source: 'manual' as const,
      matched_rule_id: null,
    };

    try {
      if (credit.id) {
        const res = await updateCredit(credit.id, payload);
        if (!res.success) throw new Error(res.error);
      }

      if (saveAsRule) {
        const kw = ruleKeyword.trim();
        const { data: existingRules, error: fetchErr } = await supabase
          .from('credit_rules')
          .select('*')
          .eq('keyword', kw);

        if (fetchErr) {
          toast.error('Credit updated, but rule creation failed (Database Error).');
        } else if (existingRules && existingRules.length > 0) {
          const existing = existingRules[0];
          const isSameMapping = isSameCreditRuleMapping(existing, {
            ...categoryPayload,
            source: formData.source || null,
          });

          if (isSameMapping) {
            toast.success('Credit updated. (Automation rule already exists)');
          } else {
            toast.error('Credit updated, but automation rule was NOT created because this keyword already has a different mapping.');
          }
        } else {
          const { error: insertErr } = await supabase
            .from('credit_rules')
            .insert([{
              keyword: kw,
              main_category: categoryPayload.main_category,
              sub_category1: categoryPayload.sub_category1,
              sub_category2: categoryPayload.sub_category2,
              sub_category3: categoryPayload.sub_category3,
              sub_category3_values: normalizePathLevel5Values(categoryPayload.sub_category3_values),
              source: formData.source || null,
              payment_mode: formData.payment_mode || null,
              priority: 50,
              is_active: true
            }]);

          if (insertErr) {
            const msg = insertErr.code === '23505'
              ? `A credit rule for keyword "${kw}" already exists.`
              : insertErr.message;
            toast.error(`Credit updated, but rule creation failed: ${msg}`);
          } else {
            toast.success('Credit updated and automation rule created successfully!');
          }
        }
      } else {
        toast.success('Credit updated successfully.');
      }

      onSuccess();
    } catch (err: unknown) {
      if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Failed to update credit transaction');
      }
    }
  };

  return (
    <>
      {error && (
        <div className="mb-4 p-3 bg-rose-500/10 border border-rose-500/20 text-rose-400 rounded-xl text-xs font-medium">
          {error}
        </div>
      )}

      <form id={formId} onSubmit={handleSubmit} className="space-y-6">

        {/* Section 1: Transaction Details */}
        <div className="space-y-4">
          <h4 className="text-xs font-semibold text-purple-400 uppercase tracking-wider">Transaction Details</h4>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Amount *</label>
              <input
                type="number"
                name="amount"
                required
                value={formData.amount || ''}
                onChange={handleChange}
                className="w-full bg-slate-900 border border-slate-700/80 text-slate-100 text-sm rounded-xl px-3 py-2 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500/30 transition-all"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Source</label>
              <input
                type="text"
                name="source"
                value={formData.source || ''}
                onChange={handleChange}
                placeholder="Where did this come from?"
                className="w-full bg-slate-900 border border-slate-700/80 text-slate-100 text-sm rounded-xl px-3 py-2 placeholder-slate-500 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500/30 transition-all"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Payment Mode</label>
              <select
                name="payment_mode"
                value={formData.payment_mode || ''}
                onChange={handleChange}
                className="w-full bg-slate-900 border border-slate-700/80 text-slate-100 text-sm rounded-xl px-3 py-2 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500/30 transition-all"
              >
                <option value="" className="bg-slate-900 text-slate-400">Select Mode</option>
                <option value="Bank Transfer" className="bg-slate-900 text-slate-100">Bank Transfer</option>
                <option value="UPI" className="bg-slate-900 text-slate-100">UPI</option>
                <option value="Cheque" className="bg-slate-900 text-slate-100">Cheque</option>
                <option value="Cash" className="bg-slate-900 text-slate-100">Cash</option>
                <option value="Other" className="bg-slate-900 text-slate-100">Other</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Bank Account</label>
              <input
                type="text"
                name="bank_account"
                value={formData.bank_account || ''}
                onChange={handleChange}
                placeholder="E.g. HDFC 1234"
                className="w-full bg-slate-900 border border-slate-700/80 text-slate-100 text-sm rounded-xl px-3 py-2 placeholder-slate-500 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500/30 transition-all"
              />
            </div>
          </div>
        </div>

        {/* Section 2: Categories */}
        <div className="space-y-4">
          <h4 className="text-xs font-semibold text-purple-400 uppercase tracking-wider">Categories</h4>
          <CategoryPathSelector
            value={categoryPath}
            onChange={setCategoryPath}
            canRemove={false}
            showHeader={false}
            variant="editor"
          />
        </div>

        {/* Section 3: Additional */}
        <div className="space-y-4">
          <h4 className="text-xs font-semibold text-purple-400 uppercase tracking-wider">Additional</h4>
          <div className="space-y-1">
            <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Notes (Extracted Text)</label>
            <textarea
              name="notes"
              value={formData.notes || ''}
              onChange={handleChange}
              placeholder="Any additional notes..."
              rows={3}
              className="w-full bg-slate-900 border border-slate-700/80 text-slate-100 text-sm rounded-xl px-3 py-2 placeholder-slate-500 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500/30 resize-none font-mono transition-all"
            />
          </div>
        </div>

        {/* Section 4: Automation */}
        <div className="space-y-4 pt-4 border-t border-slate-700/60">
          <div className="flex items-center gap-2.5">
            <input
              type="checkbox"
              id={`saveAsRule-${credit.id}`}
              checked={saveAsRule}
              onChange={(e) => setSaveAsRule(e.target.checked)}
              className="w-4 h-4 rounded border-slate-700 text-purple-600 focus:ring-purple-500 bg-slate-900 cursor-pointer"
            />
            <label htmlFor={`saveAsRule-${credit.id}`} className="text-xs sm:text-sm font-medium text-slate-200 cursor-pointer select-none">
              Save this correction as an automation rule for future transactions
            </label>
          </div>

          {saveAsRule && (
            <div className="space-y-2 pl-6 fade-in">
              <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Keyword Confirmation</label>
              <input
                type="text"
                required
                value={ruleKeyword}
                onChange={(e) => setRuleKeyword(e.target.value)}
                placeholder="Enter automation keyword (e.g., flipkart)"
                className="w-full bg-slate-900 border border-slate-700/80 text-slate-100 text-sm rounded-xl px-3 py-2 placeholder-slate-500 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500/30 font-mono transition-all"
              />
              <p className="text-[11px] text-slate-400 leading-tight">
                This exact keyword will be matched against future transactions to automatically categorize them. Ensure it is unique enough to avoid false positives.
              </p>
            </div>
          )}
        </div>

      </form>
    </>
  );
};
