/** What a Cloud Billing budget notification reports about the budget's current period. */
export type BudgetAlert = {
  budgetDisplayName: string;
  costAmount: number;
  budgetAmount: number;
  currencyCode: string;
};

/**
 * Whether the guard disables the project's billing: when positive cost for the current period
 * reaches or exceeds the configured budget amount. Cloud Billing Budgets repeatedly pushes
 * cumulative spend throughout the month, so costs below the budget leave billing enabled and
 * non-positive costs never trigger a shutdown.
 */
export function shouldDisableBilling({ costAmount, budgetAmount }: BudgetAlert): boolean {
  return costAmount > 0 && costAmount >= budgetAmount;
}
