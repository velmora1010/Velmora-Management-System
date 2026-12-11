-- Additive, idempotent migration extending public.credits_row and public.credit_rules
-- from 3 category levels to the complete 5-level Finance Category hierarchy.
-- Preserves all existing 1-3 level records and reuses public.normalize_expense_level5_jsonb().

BEGIN;

-- ============================================================================
-- 1. Extend public.credits_row with Level 4 & Level 5 category columns
-- ============================================================================
ALTER TABLE public.credits_row
  ADD COLUMN IF NOT EXISTS sub_category3 TEXT,
  ADD COLUMN IF NOT EXISTS sub_category3_values JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'credits_row_sub3_values_is_array'
      AND conrelid = 'public.credits_row'::regclass
  ) THEN
    ALTER TABLE public.credits_row
      ADD CONSTRAINT credits_row_sub3_values_is_array
      CHECK (jsonb_typeof(sub_category3_values) = 'array');
  END IF;
END $$;

-- ============================================================================
-- 2. Extend public.credit_rules with Level 4 & Level 5 category columns
-- ============================================================================
ALTER TABLE public.credit_rules
  ADD COLUMN IF NOT EXISTS sub_category3 TEXT,
  ADD COLUMN IF NOT EXISTS sub_category3_values JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'credit_rules_sub3_values_is_array'
      AND conrelid = 'public.credit_rules'::regclass
  ) THEN
    ALTER TABLE public.credit_rules
      ADD CONSTRAINT credit_rules_sub3_values_is_array
      CHECK (jsonb_typeof(sub_category3_values) = 'array');
  END IF;
END $$;

-- ============================================================================
-- 3. Reuse public.normalize_expense_level5_jsonb() on INSERT/UPDATE
-- ============================================================================
CREATE OR REPLACE FUNCTION public.normalize_credit_level5_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.sub_category3 := NULLIF(btrim(NEW.sub_category3), '');
  NEW.sub_category3_values := public.normalize_expense_level5_jsonb(NEW.sub_category3_values);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_normalize_credits_row_level5 ON public.credits_row;
CREATE TRIGGER trg_normalize_credits_row_level5
  BEFORE INSERT OR UPDATE ON public.credits_row
  FOR EACH ROW
  EXECUTE FUNCTION public.normalize_credit_level5_trigger();

DROP TRIGGER IF EXISTS trg_normalize_credit_rules_level5 ON public.credit_rules;
CREATE TRIGGER trg_normalize_credit_rules_level5
  BEFORE INSERT OR UPDATE ON public.credit_rules
  FOR EACH ROW
  EXECUTE FUNCTION public.normalize_credit_level5_trigger();

COMMIT;
