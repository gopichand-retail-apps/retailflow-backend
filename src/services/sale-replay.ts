import type { DemoUser, RetailDatabase } from '../db/database.js'
import { ApiError } from '../http/api-error.js'
import { replayOwnerMismatch, ReplayRefusedError } from '../http/audit.js'

export async function findExistingSale(
  database: RetailDatabase,
  scope: { user: DemoUser; requestHash: string },
  idempotencyKey: string,
) {
  const result = await database.query<{ id: string; requestHash: string; storeId: string; cashierId: string }>(
    `SELECT id, request_hash AS "requestHash", store_id AS "storeId", cashier_id AS "cashierId"
     FROM sales WHERE idempotency_key = $1`,
    [idempotencyKey],
  )
  const existing = result.rows[0]
  if (!existing) return undefined

  // A key replays only for the store and operator that created it, and only for the same payload.
  const reason = replayOwnerMismatch(scope.user, existing.storeId, existing.cashierId)
  if (reason || existing.requestHash !== scope.requestHash) {
    throw new ReplayRefusedError({
      user: scope.user,
      key: idempotencyKey,
      entityType: 'sale',
      entityId: existing.id,
      reasonCode: reason ?? 'PAYLOAD_MISMATCH',
      publicError: new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'That key was already used for a different checkout'),
    })
  }

  return existing
}
