import { createRequestBudget } from './requestBudget.js'
import type { WorkspacePool } from './types.js'

export function createDiscoveryBudget(pool: WorkspacePool) {
  return (userId: string) => createRequestBudget(pool, `workspace-discovery:${userId}`, 120)()
}
