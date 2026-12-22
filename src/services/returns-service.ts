import { randomUUID } from 'node:crypto'
import type { DemoUser, RetailDatabase } from '../db/database.js'
import { calculateRefundPortion } from '../domain/returns.js'
import { ApiError, requireValue } from '../http/api-error.js'
import { recordAuditEvent, replayOwnerMismatch, ReplayRefusedError } from '../http/audit.js'
import type { ReturnDisposition, ReturnInput } from '../sales-schema.js'
import { findSale, hashRequest, listSaleLines, type SaleLineRow } from './sales-service.js'

export async function createReturn(input: {
  database: RetailDatabase
  user: DemoUser
  saleId: string
  body: ReturnInput
  idempotencyKey: string
}) {
  const { database, user, saleId, body, idempotencyKey } = input
  const defaultDisposition = body.reason === 'damaged' ? 'damaged' : 'restock'
  const requestedItems = body.items.map((item) => ({ ...item, disposition: item.disposition ?? defaultDisposition }))
  const requestHash = hashRequest({ items: requestedItems, reason: body.reason })
  // Pre-002 returns always restocked, even when the reason was damaged.
  const legacyHash = body.items.some((item) => item.disposition === 'damaged')
    ? undefined
    : hashRequest({
        items: body.items.map(({ saleLineId, quantity }) => ({ saleLineId, quantity })),
        reason: body.reason,
      })
  const scope: ReplayScope = { user, saleId, requestHash, legacyHash }
  // Authorize the caller against the sale before any replay lookup can return a stored result.
  await findSale(database, saleId, user).catch(async (error: unknown) => {
    if (error instanceof ApiError && error.code === 'SALE_NOT_FOUND') {
      const refused = await lookupReturnByKey(database, idempotencyKey)
      if (refused) {
        throw new ReplayRefusedError({
          user,
          key: idempotencyKey,
          entityType: 'return',
          entityId: refused.id,
          reasonCode: 'STORE_MISMATCH',
          publicError: error,
        })
      }
    }
    throw error
  })
  const existing = await findReturnByKey(database, scope, idempotencyKey)
  if (existing) return getReturn(database, existing.id)

  return database.transaction(async () => {
    const sale = await findSale(database, saleId, user, true)
    const duplicate = await findReturnByKey(database, scope, idempotencyKey)
    if (duplicate) return getReturn(database, duplicate.id)

    const lines = await listSaleLines(database, saleId)
    const items = calculateReturnItems(lines, requestedItems)
    const refundMinor = items.reduce((sum, item) => sum + item.refundMinor, 0)
    if (items.some((item) => item.refundMinor < 1)) {
      throw new ApiError(409, 'RETURN_EMPTY', 'A return line has no refundable amount remaining')
    }

    const returnId = randomUUID()
    const inserted = await database.query<{ id: string }>(
      `INSERT INTO returns (
        id, store_id, sale_id, supervisor_id, idempotency_key, request_hash, reason, refund_minor
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [returnId, user.storeId, sale.id, user.id, idempotencyKey, requestHash, body.reason, refundMinor],
    )
    if (inserted.rows.length === 0) {
      const concurrentDuplicate = await findReturnByKey(database, scope, idempotencyKey)
      if (concurrentDuplicate) return getReturn(database, concurrentDuplicate.id)
      throw new ReplayRefusedError({
        user,
        key: idempotencyKey,
        entityType: 'return',
        reasonCode: 'KEY_CONFLICT',
        publicError: new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Return request was already processed'),
      })
    }

    await persistReturnLines(database, user, returnId, items)
    await updateSaleReturnStatus(database, saleId)
    await recordAuditEvent(database, {
      storeId: user.storeId,
      actorId: user.id,
      eventName: 'sale.returned',
      entityType: 'sale',
      entityId: saleId,
      metadata: { itemCount: items.length, refundMinor, reason: body.reason },
    })
    return { id: returnId, saleId, refundMinor, reason: body.reason }
  })
}

interface RequestedItem {
  saleLineId: string
  quantity: number
  disposition: ReturnDisposition
}

interface RefundItem extends Omit<RequestedItem, 'saleLineId'> {
  line: SaleLineRow
  refundMinor: number
}

function calculateReturnItems(lines: SaleLineRow[], items: RequestedItem[]): RefundItem[] {
  const quantities = new Map<string, Record<ReturnDisposition, number>>()
  for (const item of items) {
    const counts = quantities.get(item.saleLineId) ?? { restock: 0, damaged: 0 }
    counts[item.disposition] += item.quantity
    quantities.set(item.saleLineId, counts)
  }

  return [...quantities.entries()].flatMap(([lineId, counts]): RefundItem[] => {
    const line = lines.find((candidate) => candidate.id === lineId)
    if (!line) throw new ApiError(404, 'SALE_LINE_NOT_FOUND', 'One or more sale items were not found')
    const quantity = counts.restock + counts.damaged
    if (quantity > line.quantity - line.returnedQuantity) {
      throw new ApiError(409, 'RETURN_QUANTITY_EXCEEDED', 'Return quantity exceeds the items remaining')
    }

    const refundMinor = calculateRefundPortion({
      lineTotalMinor: line.totalMinor,
      soldQuantity: line.quantity,
      alreadyRefundedMinor: line.refundedMinor,
      alreadyReturnedQuantity: line.returnedQuantity,
      returningQuantity: quantity,
    })
    if (counts.restock === 0) return [{ line, quantity, refundMinor, disposition: 'damaged' }]
    if (counts.damaged === 0) return [{ line, quantity, refundMinor, disposition: 'restock' }]
    const restockRefund = calculateRefundPortion({
      lineTotalMinor: refundMinor,
      soldQuantity: quantity,
      alreadyRefundedMinor: 0,
      alreadyReturnedQuantity: 0,
      returningQuantity: counts.restock,
    })
    return [
      { line, quantity: counts.restock, refundMinor: restockRefund, disposition: 'restock' },
      { line, quantity: counts.damaged, refundMinor: refundMinor - restockRefund, disposition: 'damaged' },
    ]
  })
}

interface ReplayScope {
  user: DemoUser
  saleId: string
  requestHash: string
  legacyHash: string | undefined
}

async function lookupReturnByKey(database: RetailDatabase, key: string) {
  const result = await database.query<{
    id: string
    requestHash: string
    storeId: string
    supervisorId: string
    saleId: string
  }>(
    `SELECT id, request_hash AS "requestHash", store_id AS "storeId",
      supervisor_id AS "supervisorId", sale_id AS "saleId"
     FROM returns WHERE idempotency_key = $1`,
    [key],
  )
  return result.rows[0]
}

async function findReturnByKey(database: RetailDatabase, scope: ReplayScope, key: string) {
  const duplicate = await lookupReturnByKey(database, key)
  if (!duplicate) return undefined

  // A key replays only for the store, operator and sale that created it, and only for the same payload.
  const ownerMismatch = replayOwnerMismatch(scope.user, duplicate.storeId, duplicate.supervisorId)
  const samePayload = duplicate.requestHash === scope.requestHash || duplicate.requestHash === scope.legacyHash
  const saleMismatch = duplicate.saleId !== scope.saleId
  if (ownerMismatch || saleMismatch || !samePayload) {
    throw new ReplayRefusedError({
      user: scope.user,
      key,
      entityType: 'return',
      entityId: duplicate.id,
      reasonCode: ownerMismatch ?? (saleMismatch ? 'SALE_MISMATCH' : 'PAYLOAD_MISMATCH'),
      publicError: new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'That key was already used for a different return'),
    })
  }
  return duplicate
}

async function persistReturnLines(
  database: RetailDatabase,
  user: DemoUser,
  returnId: string,
  items: RefundItem[],
): Promise<void> {
  for (const item of items) {
    await database.query(
      `INSERT INTO return_lines (id, return_id, sale_line_id, product_id, quantity, refund_minor, disposition)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), returnId, item.line.id, item.line.productId, item.quantity, item.refundMinor, item.disposition],
    )
    if (item.disposition === 'damaged') continue
    await database.query('UPDATE products SET stock_quantity = stock_quantity + $1 WHERE id = $2 AND store_id = $3', [
      item.quantity,
      item.line.productId,
      user.storeId,
    ])
    await database.query(
      `INSERT INTO inventory_movements (
        id, store_id, product_id, actor_id, return_id, quantity_delta, reason
      ) VALUES ($1, $2, $3, $4, $5, $6, 'return')`,
      [randomUUID(), user.storeId, item.line.productId, user.id, returnId, item.quantity],
    )
  }
}

async function updateSaleReturnStatus(database: RetailDatabase, saleId: string): Promise<void> {
  const result = await database.query<{ remaining: number }>(
    `SELECT COALESCE(SUM(sl.quantity - COALESCE(returned.quantity, 0)), 0)::INTEGER AS remaining
     FROM sale_lines sl
     LEFT JOIN (
       SELECT sale_line_id, SUM(quantity)::INTEGER AS quantity
       FROM return_lines GROUP BY sale_line_id
     ) returned ON returned.sale_line_id = sl.id
     WHERE sl.sale_id = $1`,
    [saleId],
  )
  const status = result.rows[0]?.remaining === 0 ? 'returned' : 'partially_returned'
  await database.query('UPDATE sales SET status = $1 WHERE id = $2', [status, saleId])
}

async function getReturn(database: RetailDatabase, returnId: string) {
  const result = await database.query(
    `SELECT id, sale_id AS "saleId", reason, refund_minor AS "refundMinor",
      created_at AS "createdAt" FROM returns WHERE id = $1`,
    [returnId],
  )
  return requireValue(result.rows[0], 'Return was not found')
}
