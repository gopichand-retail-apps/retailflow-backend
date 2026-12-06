import { createHash, randomUUID } from 'node:crypto'
import type { DemoUser, RetailDatabase } from '../db/database.js'
import { ApiError } from './api-error.js'

interface AuditEventInput {
  storeId: string
  actorId: string
  eventName: string
  entityType: string
  entityId: string
  metadata: Record<string, number | string | boolean>
}

export async function recordAuditEvent(database: RetailDatabase, event: AuditEventInput): Promise<void> {
  await database.query(
    `INSERT INTO audit_events (
      id, store_id, actor_id, event_name, entity_type, entity_id, metadata
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::JSONB)`,
    [
      randomUUID(),
      event.storeId,
      event.actorId,
      event.eventName,
      event.entityType,
      event.entityId,
      JSON.stringify(event.metadata),
    ],
  )
}

type ReplayRefusal = 'STORE_MISMATCH' | 'OWNER_MISMATCH' | 'SALE_MISMATCH' | 'PAYLOAD_MISMATCH' | 'KEY_CONFLICT'

export function replayOwnerMismatch(user: DemoUser, storeId: string, ownerId: string) {
  if (storeId !== user.storeId) return 'STORE_MISMATCH'
  if (ownerId !== user.id) return 'OWNER_MISMATCH'
  return undefined
}

export class ReplayRefusedError extends ApiError {
  private readonly event: AuditEventInput

  constructor(input: {
    user: DemoUser
    key: string
    entityType: 'sale' | 'return'
    entityId?: string
    reasonCode: ReplayRefusal
    publicError: ApiError
  }) {
    super(input.publicError.status, input.publicError.code, input.publicError.message)
    this.event = {
      storeId: input.user.storeId,
      actorId: input.user.id,
      entityType: input.entityType,
      entityId: input.entityId ?? '',
      eventName: 'idempotency.replay_refused',
      metadata: {
        reasonCode: input.reasonCode,
        keyDigest: createHash('sha256').update(input.key).digest('hex').slice(0, 12),
      },
    }
  }

  record(database: RetailDatabase, requestId: string): Promise<void> {
    // The refused command may have rolled back. Serialize the audit write separately.
    return database.transaction(() =>
      recordAuditEvent(database, {
        ...this.event,
        metadata: { ...this.event.metadata, requestId },
      }),
    )
  }
}
