// Explicit D1 query budget accounting.
// No imports, no side effects, no global mutable state.

export const D1_QUERY_LIMIT = 50;
export const DB_PRUNE_FINAL_QUERY_RESERVE = 4;

export interface QueryBudget {
  limit: number;
  reserve: number;
  used: number;
}

export function createQueryBudget(
  limit: number = D1_QUERY_LIMIT,
  reserve: number = DB_PRUNE_FINAL_QUERY_RESERVE,
  prefixUsed: number = 0
): QueryBudget {
  return {
    limit,
    reserve,
    used: prefixUsed
  };
}

export function budgetRemaining(budget: QueryBudget): number {
  return Math.max(0, budget.limit - budget.reserve - budget.used);
}

export function consumeQuery(budget: QueryBudget): void {
  if (budget.used + 1 > budget.limit - budget.reserve) {
    throw new Error("D1 query budget exhausted; final reserve kept");
  }
  budget.used += 1;
}
