import { describe, expect, it } from 'vitest';
import { shouldDisableBilling, type BudgetAlert } from './budget-alert.ts';

function alert(costAmount: number, budgetAmount: number): BudgetAlert {
  return { budgetDisplayName: 'vexto-staging', costAmount, budgetAmount, currencyCode: 'USD' };
}

describe('shouldDisableBilling', () => {
  it('is true when positive cost reaches the budget amount', () => {
    expect(shouldDisableBilling(alert(1, 1))).toBe(true);
    expect(shouldDisableBilling(alert(0.01, 0.01))).toBe(true);
  });

  it('is true when positive cost exceeds the budget amount', () => {
    expect(shouldDisableBilling(alert(1.05, 1))).toBe(true);
    expect(shouldDisableBilling(alert(0.02, 0.01))).toBe(true);
    expect(shouldDisableBilling(alert(5, 0))).toBe(true);
  });

  it('is false when positive cost is still below the budget amount', () => {
    expect(shouldDisableBilling(alert(0.17, 1))).toBe(false);
    expect(shouldDisableBilling(alert(0.99, 1))).toBe(false);
    expect(shouldDisableBilling(alert(0.001, 100))).toBe(false);
  });

  it('is false when cost is zero or negative, whatever the budget', () => {
    expect(shouldDisableBilling(alert(0, 0.01))).toBe(false);
    expect(shouldDisableBilling(alert(0, 0))).toBe(false);
    expect(shouldDisableBilling(alert(0, -1))).toBe(false);
    expect(shouldDisableBilling(alert(-0.5, 1))).toBe(false);
  });
});
