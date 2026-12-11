import assert from 'node:assert/strict';
import {
  formatCreditSubcategoryDisplay,
  isSameCreditRuleMapping,
  matchesCreditSearch,
  normalizeCreditCategoryFields,
  serializeCreditCategoryPath,
  toCreditCategoryPathState,
} from './creditCategoryUtils';
import { CreditRuleEngine, type CreditRule } from '../../../utils/rules/CreditRuleEngine';

// 1. Existing 3-level credit load & save preservation
const legacyThreeLevel = normalizeCreditCategoryFields({
  main_category: 'Sales',
  sub_category1: 'Online',
  sub_category2: 'Website',
});
assert.equal(legacyThreeLevel.sub_category3, null);
assert.deepEqual(legacyThreeLevel.sub_category3_values, []);

const threeLevelState = toCreditCategoryPathState(legacyThreeLevel);
assert.deepEqual(threeLevelState, {
  main_category: 'Sales',
  sub_category1: 'Online',
  sub_category2: 'Website',
  sub_category3: null,
  sub_category3_values: [],
});
assert.deepEqual(serializeCreditCategoryPath(threeLevelState, 'Sales'), {
  main_category: 'Sales',
  sub_category1: 'Online',
  sub_category2: 'Website',
  sub_category3: null,
  sub_category3_values: [],
});

// 2. New 5-level credit (Operations -> Infrastructure -> Wifi -> Founders Office -> Airtel) + L5 normalization
const fiveLevelNormalized = normalizeCreditCategoryFields({
  main_category: 'Operations',
  sub_category1: 'Infrastructure',
  sub_category2: 'Wifi',
  sub_category3: ' Founders Office ',
  sub_category3_values: [' Hyperband ', 'Airtel', 'Airtel', ''],
});
assert.equal(fiveLevelNormalized.sub_category3, 'Founders Office');
assert.deepEqual(fiveLevelNormalized.sub_category3_values, ['Airtel', 'Hyperband']);

const fiveLevelState = toCreditCategoryPathState(fiveLevelNormalized);
assert.deepEqual(serializeCreditCategoryPath(fiveLevelState, 'Operations'), {
  main_category: 'Operations',
  sub_category1: 'Infrastructure',
  sub_category2: 'Wifi',
  sub_category3: 'Founders Office',
  sub_category3_values: ['Airtel', 'Hyperband'],
});

// 3. Uncategorized record preservation
const uncatState = toCreditCategoryPathState({
  main_category: 'Uncategorized',
  sub_category1: null,
  sub_category2: null,
});
assert.equal(uncatState.main_category, '');
assert.deepEqual(serializeCreditCategoryPath(uncatState, 'Uncategorized'), {
  main_category: 'Uncategorized',
  sub_category1: null,
  sub_category2: null,
  sub_category3: null,
  sub_category3_values: [],
});

// 4. Legacy inactive category preservation
const legacyInactiveState = toCreditCategoryPathState({
  main_category: 'Legacy Dept',
  sub_category1: 'Legacy Cat',
  sub_category2: 'Legacy Sub1',
  sub_category3: null,
  sub_category3_values: [],
});
assert.deepEqual(serializeCreditCategoryPath(legacyInactiveState, 'Legacy Dept'), {
  main_category: 'Legacy Dept',
  sub_category1: 'Legacy Cat',
  sub_category2: 'Legacy Sub1',
  sub_category3: null,
  sub_category3_values: [],
});

// 5. Credit rule 5-level duplicate mapping comparison (including normalized L5 order)
assert.equal(
  isSameCreditRuleMapping(
    {
      main_category: 'Operations',
      sub_category1: 'Infrastructure',
      sub_category2: 'Wifi',
      sub_category3: 'Founders Office',
      sub_category3_values: ['Hyperband', 'Airtel'],
      source: 'ICICI',
    },
    {
      main_category: 'Operations',
      sub_category1: 'Infrastructure',
      sub_category2: 'Wifi',
      sub_category3: 'Founders Office',
      sub_category3_values: ['Airtel', 'Hyperband'],
      source: 'ICICI',
    }
  ),
  true
);

assert.equal(
  isSameCreditRuleMapping(
    {
      main_category: 'Operations',
      sub_category1: 'Infrastructure',
      sub_category2: 'Wifi',
      sub_category3: 'Founders Office',
      sub_category3_values: ['Airtel'],
      source: 'ICICI',
    },
    {
      main_category: 'Operations',
      sub_category1: 'Infrastructure',
      sub_category2: 'Wifi',
      sub_category3: 'Founders Office',
      sub_category3_values: ['Hyperband'],
      source: 'ICICI',
    }
  ),
  false
);

// 6. CreditRuleEngine 3-level & 5-level rule matching
const rules: CreditRule[] = [
  {
    id: 'r1',
    keyword: 'airtel',
    main_category: 'Operations',
    sub_category1: 'Infrastructure',
    sub_category2: 'Wifi',
    sub_category3: 'Founders Office',
    sub_category3_values: ['Airtel'],
    source: 'Bank',
    payment_mode: 'UPI',
    priority: 10,
  },
  {
    id: 'r2',
    keyword: 'shopify',
    main_category: 'Sales',
    sub_category1: 'Online',
    sub_category2: 'Website',
    source: 'Shopify',
    payment_mode: 'Bank Transfer',
    priority: 20,
  },
];

const matched5 = CreditRuleEngine.applyCreditRules(
  { sequence: 1, amount: 1500, notes: 'NEFT AIRTEL REFUND' },
  rules
);
assert.equal(matched5.main_category, 'Operations');
assert.equal(matched5.sub_category3, 'Founders Office');
assert.deepEqual(matched5.sub_category3_values, ['Airtel']);

const matched3 = CreditRuleEngine.applyCreditRules(
  { sequence: 2, amount: 2500, notes: 'SHOPIFY PAYOUT' },
  rules
);
assert.equal(matched3.main_category, 'Sales');
assert.equal(matched3.sub_category2, 'Website');
assert.deepEqual(matched3.sub_category3_values, []);

// 7. Credit card display & search across Level 4 & Level 5
assert.equal(
  formatCreditSubcategoryDisplay(fiveLevelNormalized),
  'Infrastructure › Wifi › Founders Office › Airtel, Hyperband'
);
assert.equal(matchesCreditSearch(fiveLevelNormalized, 'founders office'), true);
assert.equal(matchesCreditSearch(fiveLevelNormalized, 'airtel'), true);
assert.equal(matchesCreditSearch(fiveLevelNormalized, 'nonexistent'), false);

console.log('All 5-level Credit category & rule tests passed!');
