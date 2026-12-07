import { randomUUID } from 'node:crypto'
import pino from 'pino'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../app.js'
import type { RetailDatabase } from '../db/database.js'
import { openSharedTestDatabase, resetSharedTestDatabase } from '../test-support/shared-database.js'

const coffee = 'product-coffee-beans'
const mug = 'product-ceramic-mug'

describe('return disposition', () => {
  let database: RetailDatabase
  let agent: ReturnType<typeof request.agent>

  beforeAll(async () => {
    database = await openSharedTestDatabase()
  })

  afterAll(async () => database.close())

  beforeEach(async () => {
    await resetSharedTestDatabase(database)
    agent = request.agent(
      createApp({
        database,
        frontendOrigin: 'http://127.0.0.1:5003',
        environment: 'test',
        sessionTtlHours: 8,
        logger: pino({ level: 'silent' }),
      }),
    )
    await agent.post('/api/auth/demo-login').send({ role: 'supervisor' }).expect(200)
  })

  async function sell(products = [coffee], quantity = 1) {
    const items = products.map((productId) => ({ productId, quantity }))
    const { body } = await agent.post('/api/sales/quote').send({ items }).expect(200)
    const { body: result } = await agent
      .post('/api/sales')
      .set('Idempotency-Key', randomUUID())
      .send({ items, tenders: [{ kind: 'cash', amountMinor: body.quote.totalMinor }] })
      .expect(201)
    return {
      id: result.sale.id as string,
      firstLineId: result.sale.lines[0].id as string,
      lines: result.sale.lines as Array<{ id: string; productId: string }>,
    }
  }

  function postReturn(saleId: string, payload: object, key = randomUUID()) {
    return agent.post(`/api/sales/${saleId}/returns`).set('Idempotency-Key', key).send(payload)
  }

  async function stock(productId: string) {
    const result = await database.query<{ stock: number }>(
      'SELECT stock_quantity AS stock FROM products WHERE id = $1',
      [productId],
    )
    return result.rows[0]?.stock
  }

  it('keeps an omitted disposition for a damaged reason out of stock and stores it', async () => {
    const sale = await sell()
    const result = await postReturn(sale.id, {
      reason: 'damaged',
      items: [{ saleLineId: sale.firstLineId, quantity: 1 }],
    }).expect(201)
    expect(await stock(coffee)).toBe(17)
    expect((await database.query('SELECT disposition FROM return_lines')).rows).toEqual([{ disposition: 'damaged' }])
    expect(
      (await database.query('SELECT id FROM inventory_movements WHERE return_id = $1', [result.body.return.id])).rows,
    ).toHaveLength(0)
  })

  it('restocks only eligible lines on a mixed return and reports both dispositions', async () => {
    const sale = await sell([coffee, mug])
    const items = sale.lines.map((line) => ({
      saleLineId: line.id,
      quantity: 1,
      disposition: line.productId === coffee ? 'restock' : 'damaged',
    }))
    await postReturn(sale.id, { reason: 'damaged', items }).expect(201)
    expect(await stock(coffee)).toBe(18)
    expect(await stock(mug)).toBe(8)
    const movements = await database.query(
      "SELECT product_id, quantity_delta FROM inventory_movements WHERE reason = 'return'",
    )
    expect(movements.rows).toEqual([{ product_id: coffee, quantity_delta: 1 }])
    const { body } = await agent.get(`/api/sales/${sale.id}`).expect(200)
    expect(body.sale.returns[0].items).toEqual(expect.arrayContaining(items))
  })

  it('replays the same disposition and refuses a changed disposition for the same key', async () => {
    const sale = await sell()
    const key = randomUUID()
    const line = { saleLineId: sale.firstLineId, quantity: 1 }
    const payload = { reason: 'other', items: [{ ...line, disposition: 'restock' }] }
    const first = await postReturn(sale.id, payload, key).expect(201)
    const replay = await postReturn(sale.id, payload, key).expect(201)
    expect(replay.body.return.id).toBe(first.body.return.id)
    const refused = await postReturn(sale.id, { ...payload, items: [{ ...line, disposition: 'damaged' }] }, key).expect(
      409,
    )
    expect(refused.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(await stock(coffee)).toBe(18)
  })

  it('splits a sold line by disposition without duplicating its refund entitlement', async () => {
    const sale = await sell([coffee], 2)
    const saleLineId = sale.firstLineId
    await postReturn(sale.id, {
      reason: 'other',
      items: [
        { saleLineId, quantity: 1, disposition: 'restock' },
        { saleLineId, quantity: 1, disposition: 'damaged' },
      ],
    }).expect(201)
    const { body } = await agent.get(`/api/sales/${sale.id}`).expect(200)
    expect(body.sale.lines[0]).toMatchObject({ returnedQuantity: 2, refundedMinor: body.sale.totalMinor })
    expect(await stock(coffee)).toBe(17)
  })

  it('commits one of two overlapping HTTP returns for the last unit', async () => {
    const sale = await sell()
    const payload = { reason: 'other', items: [{ saleLineId: sale.firstLineId, quantity: 1 }] }
    const responses = await Promise.all([postReturn(sale.id, payload), postReturn(sale.id, payload)])
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409])
    expect(responses.find(({ status }) => status === 409)?.body.error.code).toBe('RETURN_QUANTITY_EXCEEDED')
    expect(await stock(coffee)).toBe(18)
    expect((await database.query("SELECT id FROM inventory_movements WHERE reason = 'return'")).rows).toHaveLength(1)
    expect((await database.query('SELECT id FROM return_lines')).rows).toHaveLength(1)
  })
})
