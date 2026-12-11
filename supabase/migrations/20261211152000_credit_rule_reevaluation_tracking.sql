-- Additive, idempotent provenance tracking for public.credits_row.
-- Classifies ALL existing records (categorized, Uncategorized, and NULL) as 'unknown'
-- via DEFAULT 'unknown' so no historical row is ever automatically reprocessed
-- and no existing category values or transaction fields are modified.

ALTER TABLE public.credits_row
  ADD COLUMN IF NOT EXISTS manually_edited BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS categorization_source TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS matched_rule_id UUID NULL REFERENCES public.credit_rules(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'credits_row_categorization_source_check'
      AND conrelid = 'public.credits_row'::regclass
  ) THEN
    ALTER TABLE public.credits_row
      ADD CONSTRAINT credits_row_categorization_source_check
      CHECK (categorization_source IN ('unassigned', 'auto_rule', 'manual', 'unknown'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_credits_row_reeval_eligible
  ON public.credits_row (status, manually_edited, categorization_source)
  WHERE status = 'active' AND manually_edited = FALSE;
