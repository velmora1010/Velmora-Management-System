-- Atomic Finance Category archival RPC + active category reference validation triggers.
-- Protects child categories, active transactions, and automation rules (active & inactive)
-- without modifying existing financial transactions or rules.

CREATE OR REPLACE FUNCTION public.validate_active_finance_category_path_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_main TEXT;
  v_sub1 TEXT;
  v_sub2 TEXT;
  v_sub3 TEXT;
  v_sub4 JSONB;
  v_path_label TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND
     OLD.main_category IS NOT DISTINCT FROM NEW.main_category AND
     OLD.sub_category1 IS NOT DISTINCT FROM NEW.sub_category1 AND
     OLD.sub_category2 IS NOT DISTINCT FROM NEW.sub_category2 AND
     OLD.sub_category3 IS NOT DISTINCT FROM NEW.sub_category3 AND
     OLD.sub_category3_values IS NOT DISTINCT FROM NEW.sub_category3_values
  THEN
    RETURN NEW;
  END IF;

  v_main := NULLIF(btrim(COALESCE(NEW.main_category, '')), '');
  IF v_main IS NULL OR v_main = 'Uncategorized' THEN
    RETURN NEW;
  END IF;

  v_sub1 := NULLIF(btrim(COALESCE(NEW.sub_category1, '')), '');
  v_sub2 := NULLIF(btrim(COALESCE(NEW.sub_category2, '')), '');
  v_sub3 := NULLIF(btrim(COALESCE(NEW.sub_category3, '')), '');
  v_sub4 := COALESCE(NEW.sub_category3_values, '[]'::jsonb);

  IF jsonb_typeof(v_sub4) <> 'array' THEN
    RAISE EXCEPTION 'Invalid Level 5 category values: expected JSON array.'
      USING ERRCODE = '22023';
  END IF;

  IF v_sub2 IS NOT NULL AND v_sub1 IS NULL THEN
    RAISE EXCEPTION 'Invalid Finance category hierarchy: Sub Category 1 requires Category.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_sub3 IS NOT NULL AND (v_sub1 IS NULL OR v_sub2 IS NULL) THEN
    RAISE EXCEPTION 'Invalid Finance category hierarchy: Sub Category 2 requires Category and Sub Category 1.'
      USING ERRCODE = 'P0001';
  END IF;

  IF jsonb_array_length(v_sub4) > 0 AND (v_sub1 IS NULL OR v_sub2 IS NULL OR v_sub3 IS NULL) THEN
    RAISE EXCEPTION 'Invalid Finance category hierarchy: Level 5 values require Category, Sub Category 1, and Sub Category 2.'
      USING ERRCODE = 'P0001';
  END IF;

  v_path_label := concat_ws(' / ', v_main, v_sub1, v_sub2, v_sub3);

  IF NOT EXISTS (
    SELECT 1
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND (v_sub1 IS NULL OR btrim(COALESCE(fc.sub1, '')) = v_sub1)
      AND (v_sub2 IS NULL OR btrim(COALESCE(fc.sub2, '')) = v_sub2)
      AND (v_sub3 IS NULL OR btrim(COALESCE(fc.sub3, '')) = v_sub3)
  ) THEN
    RAISE EXCEPTION 'Selected Finance category path is archived or does not exist (%). Please refresh and select an active category.', v_path_label
      USING ERRCODE = 'P0001';
  END IF;

  IF jsonb_array_length(v_sub4) > 0 THEN
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(v_sub4) AS elem(val)
      WHERE NULLIF(btrim(COALESCE(elem.val, '')), '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM public.finance_categories_rows fc
          WHERE fc.status = 'active'
            AND btrim(COALESCE(fc.main, '')) = v_main
            AND btrim(COALESCE(fc.sub1, '')) = v_sub1
            AND btrim(COALESCE(fc.sub2, '')) = v_sub2
            AND btrim(COALESCE(fc.sub3, '')) = v_sub3
            AND btrim(COALESCE(fc.sub_sub_sub_category, '')) = btrim(elem.val)
        )
    ) THEN
      RAISE EXCEPTION 'One or more selected Level 5 category values under (%) are archived or do not exist. Please refresh and try again.', v_path_label
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.validate_active_finance_category_path_trigger() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_z_validate_active_category_path ON public.expenses_row;
CREATE TRIGGER trg_z_validate_active_category_path
  BEFORE INSERT OR UPDATE ON public.expenses_row
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_active_finance_category_path_trigger();

DROP TRIGGER IF EXISTS trg_z_validate_active_category_path ON public.expense_category_paths;
CREATE TRIGGER trg_z_validate_active_category_path
  BEFORE INSERT OR UPDATE ON public.expense_category_paths
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_active_finance_category_path_trigger();

DROP TRIGGER IF EXISTS trg_z_validate_active_category_path ON public.credits_row;
CREATE TRIGGER trg_z_validate_active_category_path
  BEFORE INSERT OR UPDATE ON public.credits_row
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_active_finance_category_path_trigger();

DROP TRIGGER IF EXISTS trg_z_validate_active_category_path ON public.expense_rules;
CREATE TRIGGER trg_z_validate_active_category_path
  BEFORE INSERT OR UPDATE ON public.expense_rules
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_active_finance_category_path_trigger();

DROP TRIGGER IF EXISTS trg_z_validate_active_category_path ON public.expense_rule_category_paths;
CREATE TRIGGER trg_z_validate_active_category_path
  BEFORE INSERT OR UPDATE ON public.expense_rule_category_paths
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_active_finance_category_path_trigger();

DROP TRIGGER IF EXISTS trg_z_validate_active_category_path ON public.credit_rules;
CREATE TRIGGER trg_z_validate_active_category_path
  BEFORE INSERT OR UPDATE ON public.credit_rules
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_active_finance_category_path_trigger();

CREATE OR REPLACE FUNCTION public.archive_finance_category_node(
  p_level INTEGER,
  p_main TEXT,
  p_sub1 TEXT DEFAULT NULL,
  p_sub2 TEXT DEFAULT NULL,
  p_sub3 TEXT DEFAULT NULL,
  p_sub4 TEXT DEFAULT NULL,
  p_row_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID;
  v_is_enabled BOOLEAN;
  v_role TEXT;
  v_main TEXT := NULLIF(btrim(COALESCE(p_main, '')), '');
  v_sub1 TEXT := NULLIF(btrim(COALESCE(p_sub1, '')), '');
  v_sub2 TEXT := NULLIF(btrim(COALESCE(p_sub2, '')), '');
  v_sub3 TEXT := NULLIF(btrim(COALESCE(p_sub3, '')), '');
  v_sub4 TEXT := NULLIF(btrim(COALESCE(p_sub4, '')), '');
  v_target_ids UUID[];
  v_child_count INTEGER := 0;
  v_expenses_count INTEGER := 0;
  v_expense_paths_count INTEGER := 0;
  v_credits_count INTEGER := 0;
  v_expense_rules_count INTEGER := 0;
  v_expense_rule_paths_count INTEGER := 0;
  v_credit_rules_count INTEGER := 0;
  v_archived_count INTEGER := 0;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Access denied: authentication required.'
      USING ERRCODE = '42501';
  END IF;

  SELECT up.is_enabled, up.role
  INTO v_is_enabled, v_role
  FROM public.user_profiles up
  WHERE up.id = v_uid;

  IF NOT FOUND OR v_is_enabled IS DISTINCT FROM TRUE OR v_role IS DISTINCT FROM 'Admin' THEN
    RAISE EXCEPTION 'Access denied: Admin privileges required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_level IS NULL OR p_level < 1 OR p_level > 5 THEN
    RAISE EXCEPTION 'Invalid category level: % (expected 1-5).', p_level
      USING ERRCODE = '22023';
  END IF;

  IF v_main IS NULL THEN
    RAISE EXCEPTION 'Department (Level 1) is required.'
      USING ERRCODE = '22023';
  END IF;
  IF p_level >= 2 AND v_sub1 IS NULL THEN
    RAISE EXCEPTION 'Category (Level 2) is required.'
      USING ERRCODE = '22023';
  END IF;
  IF p_level >= 3 AND v_sub2 IS NULL THEN
    RAISE EXCEPTION 'Sub Category 1 (Level 3) is required.'
      USING ERRCODE = '22023';
  END IF;
  IF p_level >= 4 AND v_sub3 IS NULL THEN
    RAISE EXCEPTION 'Sub Category 2 (Level 4) is required.'
      USING ERRCODE = '22023';
  END IF;
  IF p_level = 5 AND (v_sub4 IS NULL OR p_row_id IS NULL) THEN
    RAISE EXCEPTION 'Sub Category 3 (Level 5) value and row ID are required.'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize against concurrent writers before reading snapshot
  SET LOCAL lock_timeout = '5s';
  LOCK TABLE
    public.credit_rules,
    public.credits_row,
    public.expense_category_paths,
    public.expense_rule_category_paths,
    public.expense_rules,
    public.expenses_row,
    public.finance_categories_rows
  IN SHARE MODE;

  -- 1. Check active child categories first
  IF p_level = 1 THEN
    SELECT COUNT(*)::INTEGER INTO v_child_count
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND NULLIF(btrim(COALESCE(fc.sub1, '')), '') IS NOT NULL;
  ELSIF p_level = 2 THEN
    SELECT COUNT(*)::INTEGER INTO v_child_count
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND btrim(COALESCE(fc.sub1, '')) = v_sub1
      AND NULLIF(btrim(COALESCE(fc.sub2, '')), '') IS NOT NULL;
  ELSIF p_level = 3 THEN
    SELECT COUNT(*)::INTEGER INTO v_child_count
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND btrim(COALESCE(fc.sub1, '')) = v_sub1
      AND btrim(COALESCE(fc.sub2, '')) = v_sub2
      AND NULLIF(btrim(COALESCE(fc.sub3, '')), '') IS NOT NULL;
  ELSIF p_level = 4 THEN
    SELECT COUNT(*)::INTEGER INTO v_child_count
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND btrim(COALESCE(fc.sub1, '')) = v_sub1
      AND btrim(COALESCE(fc.sub2, '')) = v_sub2
      AND btrim(COALESCE(fc.sub3, '')) = v_sub3
      AND NULLIF(btrim(COALESCE(fc.sub_sub_sub_category, '')), '') IS NOT NULL;
  END IF;

  -- 2. Locate exact active terminal row(s) to archive
  IF p_level = 1 THEN
    SELECT ARRAY_AGG(fc.id) INTO v_target_ids
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND NULLIF(btrim(COALESCE(fc.sub1, '')), '') IS NULL;
  ELSIF p_level = 2 THEN
    SELECT ARRAY_AGG(fc.id) INTO v_target_ids
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND btrim(COALESCE(fc.sub1, '')) = v_sub1
      AND NULLIF(btrim(COALESCE(fc.sub2, '')), '') IS NULL;
  ELSIF p_level = 3 THEN
    SELECT ARRAY_AGG(fc.id) INTO v_target_ids
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND btrim(COALESCE(fc.sub1, '')) = v_sub1
      AND btrim(COALESCE(fc.sub2, '')) = v_sub2
      AND NULLIF(btrim(COALESCE(fc.sub3, '')), '') IS NULL;
  ELSIF p_level = 4 THEN
    SELECT ARRAY_AGG(fc.id) INTO v_target_ids
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND btrim(COALESCE(fc.sub1, '')) = v_sub1
      AND btrim(COALESCE(fc.sub2, '')) = v_sub2
      AND btrim(COALESCE(fc.sub3, '')) = v_sub3
      AND NULLIF(btrim(COALESCE(fc.sub_sub_sub_category, '')), '') IS NULL;
  ELSE
    SELECT ARRAY_AGG(fc.id) INTO v_target_ids
    FROM public.finance_categories_rows fc
    WHERE fc.status = 'active'
      AND fc.id = p_row_id
      AND btrim(COALESCE(fc.main, '')) = v_main
      AND btrim(COALESCE(fc.sub1, '')) = v_sub1
      AND btrim(COALESCE(fc.sub2, '')) = v_sub2
      AND btrim(COALESCE(fc.sub3, '')) = v_sub3
      AND btrim(COALESCE(fc.sub_sub_sub_category, '')) = v_sub4;
  END IF;

  IF v_child_count > 0 THEN
    RETURN jsonb_build_object(
      'deleted', FALSE,
      'reason', 'has_children',
      'archivedCount', 0,
      'childCount', v_child_count,
      'counts', jsonb_build_object(
        'expenses', 0,
        'expensePaths', 0,
        'credits', 0,
        'expenseRules', 0,
        'expenseRulePaths', 0,
        'creditRules', 0
      )
    );
  END IF;

  IF v_target_ids IS NULL OR ARRAY_LENGTH(v_target_ids, 1) IS NULL THEN
    RETURN jsonb_build_object(
      'deleted', FALSE,
      'reason', 'not_found',
      'archivedCount', 0,
      'childCount', 0,
      'counts', jsonb_build_object(
        'expenses', 0,
        'expensePaths', 0,
        'credits', 0,
        'expenseRules', 0,
        'expenseRulePaths', 0,
        'creditRules', 0
      )
    );
  END IF;

  -- 3. Check all transaction & rule dependencies (active + inactive rules; non-archived transactions)
  SELECT COUNT(*)::INTEGER INTO v_expenses_count
  FROM public.expenses_row e
  WHERE COALESCE(e.status, 'active') <> 'archived'
    AND btrim(COALESCE(e.main_category, '')) = v_main
    AND (v_sub1 IS NULL OR btrim(COALESCE(e.sub_category1, '')) = v_sub1)
    AND (v_sub2 IS NULL OR btrim(COALESCE(e.sub_category2, '')) = v_sub2)
    AND (v_sub3 IS NULL OR btrim(COALESCE(e.sub_category3, '')) = v_sub3)
    AND (v_sub4 IS NULL OR COALESCE(e.sub_category3_values, '[]'::jsonb) @> jsonb_build_array(v_sub4));

  SELECT COUNT(*)::INTEGER INTO v_expense_paths_count
  FROM public.expense_category_paths ecp
  JOIN public.expenses_row e ON e.id = ecp.expense_id
  WHERE COALESCE(e.status, 'active') <> 'archived'
    AND btrim(COALESCE(ecp.main_category, '')) = v_main
    AND (v_sub1 IS NULL OR btrim(COALESCE(ecp.sub_category1, '')) = v_sub1)
    AND (v_sub2 IS NULL OR btrim(COALESCE(ecp.sub_category2, '')) = v_sub2)
    AND (v_sub3 IS NULL OR btrim(COALESCE(ecp.sub_category3, '')) = v_sub3)
    AND (v_sub4 IS NULL OR COALESCE(ecp.sub_category3_values, '[]'::jsonb) @> jsonb_build_array(v_sub4));

  SELECT COUNT(*)::INTEGER INTO v_credits_count
  FROM public.credits_row c
  WHERE COALESCE(c.status, 'active') <> 'archived'
    AND btrim(COALESCE(c.main_category, '')) = v_main
    AND (v_sub1 IS NULL OR btrim(COALESCE(c.sub_category1, '')) = v_sub1)
    AND (v_sub2 IS NULL OR btrim(COALESCE(c.sub_category2, '')) = v_sub2)
    AND (v_sub3 IS NULL OR btrim(COALESCE(c.sub_category3, '')) = v_sub3)
    AND (v_sub4 IS NULL OR COALESCE(c.sub_category3_values, '[]'::jsonb) @> jsonb_build_array(v_sub4));

  SELECT COUNT(*)::INTEGER INTO v_expense_rules_count
  FROM public.expense_rules er
  WHERE btrim(COALESCE(er.main_category, '')) = v_main
    AND (v_sub1 IS NULL OR btrim(COALESCE(er.sub_category1, '')) = v_sub1)
    AND (v_sub2 IS NULL OR btrim(COALESCE(er.sub_category2, '')) = v_sub2)
    AND (v_sub3 IS NULL OR btrim(COALESCE(er.sub_category3, '')) = v_sub3)
    AND (v_sub4 IS NULL OR COALESCE(er.sub_category3_values, '[]'::jsonb) @> jsonb_build_array(v_sub4));

  SELECT COUNT(*)::INTEGER INTO v_expense_rule_paths_count
  FROM public.expense_rule_category_paths ercp
  JOIN public.expense_rules er ON er.id = ercp.rule_id
  WHERE btrim(COALESCE(ercp.main_category, '')) = v_main
    AND (v_sub1 IS NULL OR btrim(COALESCE(ercp.sub_category1, '')) = v_sub1)
    AND (v_sub2 IS NULL OR btrim(COALESCE(ercp.sub_category2, '')) = v_sub2)
    AND (v_sub3 IS NULL OR btrim(COALESCE(ercp.sub_category3, '')) = v_sub3)
    AND (v_sub4 IS NULL OR COALESCE(ercp.sub_category3_values, '[]'::jsonb) @> jsonb_build_array(v_sub4));

  SELECT COUNT(*)::INTEGER INTO v_credit_rules_count
  FROM public.credit_rules cr
  WHERE btrim(COALESCE(cr.main_category, '')) = v_main
    AND (v_sub1 IS NULL OR btrim(COALESCE(cr.sub_category1, '')) = v_sub1)
    AND (v_sub2 IS NULL OR btrim(COALESCE(cr.sub_category2, '')) = v_sub2)
    AND (v_sub3 IS NULL OR btrim(COALESCE(cr.sub_category3, '')) = v_sub3)
    AND (v_sub4 IS NULL OR COALESCE(cr.sub_category3_values, '[]'::jsonb) @> jsonb_build_array(v_sub4));

  IF (
    v_expenses_count +
    v_expense_paths_count +
    v_credits_count +
    v_expense_rules_count +
    v_expense_rule_paths_count +
    v_credit_rules_count
  ) > 0 THEN
    RETURN jsonb_build_object(
      'deleted', FALSE,
      'reason', 'in_use',
      'archivedCount', 0,
      'childCount', 0,
      'counts', jsonb_build_object(
        'expenses', v_expenses_count,
        'expensePaths', v_expense_paths_count,
        'credits', v_credits_count,
        'expenseRules', v_expense_rules_count,
        'expenseRulePaths', v_expense_rule_paths_count,
        'creditRules', v_credit_rules_count
      )
    );
  END IF;

  -- 4. Archive only the exact terminal row(s)
  UPDATE public.finance_categories_rows
  SET status = 'archived'
  WHERE id = ANY(v_target_ids)
    AND status = 'active';

  GET DIAGNOSTICS v_archived_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'deleted', v_archived_count > 0,
    'reason', CASE WHEN v_archived_count > 0 THEN 'archived' ELSE 'not_found' END,
    'archivedCount', v_archived_count,
    'childCount', 0,
    'counts', jsonb_build_object(
      'expenses', 0,
      'expensePaths', 0,
      'credits', 0,
      'expenseRules', 0,
      'expenseRulePaths', 0,
      'creditRules', 0
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.archive_finance_category_node(INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_finance_category_node(INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO authenticated;
