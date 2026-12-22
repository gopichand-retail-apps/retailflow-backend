import { randomUUID } from 'node:crypto'
import pino from 'pino'
import request from 'supertest'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createApp } from '../app.js'
import type { RetailDatabase } from '../db/database.js'
import { openSharedTestDatabase, resetSharedTestDatabase } from './shared-database.js'

// Every database-backed test file resets one shared database between tests. This guards the reset itself: the
// state it leaves must equal the state of the same database straight after initialization, observed through
// separate queries. One boot only, so the hook stays far from its 10 s limit on a loaded machine.
async function snapshot(database: RetailDatabase) {
  const { rows: tables } = await database.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  )
  const rowCounts: Record<string, number> = {}
  for (const { tablename } of tables) {
    const { rows } = await database.query<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "${tablename}"`)
    rowCounts[tablename] = rows[0]?.total ?? -1
  }
  const stock = (await database.query('SELECT id, stock_quantity FROM products ORDER BY id')).rows
  return { rowCounts, stock }
}

let database: RetailDatabase
let pristine: Awaited<ReturnType<typeof snapshot>>

beforeAll(async () => {
  database = await openSharedTestDatabase()
  pristine = await snapshot(database)
})

afterAll(async () => database.close())

it('returns a used database to the state of a newly initialized one', async () => {
  const cashier = request.agent(
    createApp({
      database,
      frontendOrigin: 'http://127.0.0.1:5003',
      environment: 'test',
      sessionTtlHours: 8,
      logger: pino({ level: 'silent' }),
    }),
  )
  await cashier.post('/api/auth/demo-login').send({ role: 'cashier' }).expect(200)
  await cashier
    .post('/api/sales')
    .set('Idempotency-Key', randomUUID())
    .send({
      items: [{ productId: 'product-coffee-beans', quantity: 1 }],
      discountBasisPoints: 0,
      tenders: [{ kind: 'cash', amountMinor: 1992 }],
    })
    .expect(201)

  const used = await snapshot(database)
  expect(used.rowCounts.sales).toBe(1)
  expect(used.rowCounts.sessions).toBe(1)
  expect(used.stock).toContainEqual({ id: 'product-coffee-beans', stock_quantity: 17 })
  expect(used).not.toEqual(pristine)

  await resetSharedTestDatabase(database)
  expect(await snapshot(database)).toEqual(pristine)

  await resetSharedTestDatabase(database)
  expect(await snapshot(database)).toEqual(pristine)
})
