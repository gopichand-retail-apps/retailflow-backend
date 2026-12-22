import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openSharedTestDatabase, resetSharedTestDatabase } from '../test-support/shared-database.js'
import { createDatabase, type RetailDatabase } from './database.js'

describe('RetailDatabase transactions', () => {
  let database: RetailDatabase

  beforeAll(async () => {
    database = await openSharedTestDatabase()
  })

  afterAll(async () => database.close())

  beforeEach(async () => {
    await resetSharedTestDatabase(database)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('serializes concurrent operations on the embedded PostgreSQL connection', async () => {
    const order: string[] = []
    let signalFirstStarted = () => {}
    let releaseFirst = () => {}
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve
    })
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const first = database.transaction(async () => {
      order.push('first-enter')
      signalFirstStarted()
      await firstGate
      await database.query('SELECT 1')
      order.push('first-exit')
    })
    await firstStarted

    const second = database.transaction(async () => {
      order.push('second-enter')
      await database.query('SELECT 1')
      order.push('second-exit')
    })
    releaseFirst()
    await Promise.all([first, second])

    expect(order).toEqual(['first-enter', 'first-exit', 'second-enter', 'second-exit'])
  })

  it('preserves both operation and rollback failures when transaction cleanup fails', async () => {
    const operationFailure = new Error('transaction operation failed')
    const rollbackFailure = new Error('rollback failed')
    vi.spyOn(database, 'exec').mockImplementation(async (sql) => {
      if (sql === 'ROLLBACK') throw rollbackFailure
    })

    const failure = await database
      .transaction(async () => {
        throw operationFailure
      })
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(AggregateError)
    if (failure instanceof AggregateError) {
      expect(failure.message).toBe('Transaction and rollback both failed')
      expect(failure.errors).toEqual([operationFailure, rollbackFailure])
    }
  })
})

describe('RetailDatabase upgrade', () => {
  let database: RetailDatabase

  // A database holding only migration 001 cannot be the shared seeded one. Boot it in a hook: start-up takes
  // seconds, and inside the test it would count against the test's 5 s limit.
  beforeAll(async () => {
    database = createDatabase('memory://')
    await database.query('SELECT 1')
  })

  afterAll(async () => database.close())

  it('upgrades a database with only 001 and preserves historical restocked returns', async () => {
    await database.exec(await readFile(new URL('./migrations/001_initial.sql', import.meta.url), 'utf8'))
    await database.exec(`
      CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      INSERT INTO schema_migrations (version) VALUES ('001_initial');
      INSERT INTO stores (id, name, demo_tax_basis_points) VALUES ('history-store', 'History', 0);
      INSERT INTO users (id, store_id, display_name, role)
        VALUES ('history-user', 'history-store', 'Test', 'supervisor');
      INSERT INTO products (id, store_id, sku, barcode, name, description, category, unit_price_minor,
        stock_quantity, low_stock_threshold, image_url)
        VALUES ('history-product', 'history-store', 'SKU', '000', 'Test', 'Test', 'Test', 10, 1, 0, '/test');
      INSERT INTO sales (id, store_id, cashier_id, idempotency_key, request_hash, receipt_number, status,
        subtotal_minor, discount_minor, tax_minor, total_minor)
        VALUES ('history-sale', 'history-store', 'history-user', 'history-sale-key',
          'hash', '1', 'returned', 10, 0, 0, 10);
      INSERT INTO sale_lines (id, sale_id, product_id, sku_snapshot, name_snapshot, unit_price_minor,
        quantity, subtotal_minor, discount_minor, tax_minor, total_minor)
        VALUES ('history-line', 'history-sale', 'history-product', 'SKU', 'Test', 10, 1, 10, 0, 0, 10);
      INSERT INTO returns (id, store_id, sale_id, supervisor_id, idempotency_key, request_hash,
        reason, refund_minor)
        VALUES ('history-return', 'history-store', 'history-sale', 'history-user',
          'history-return-key', 'hash', 'damaged', 10);
      INSERT INTO return_lines (id, return_id, sale_line_id, product_id, quantity, refund_minor)
        VALUES ('history-return-line', 'history-return', 'history-line', 'history-product', 1, 10);
    `)
    await database.initialize()
    await database.initialize()
    expect((await database.query('SELECT version FROM schema_migrations ORDER BY version')).rows).toEqual([
      { version: '001_initial' },
      { version: '002_return_disposition' },
    ])
    expect((await database.query('SELECT disposition, quantity, refund_minor FROM return_lines')).rows).toEqual([
      { disposition: 'restock', quantity: 1, refund_minor: 10 },
    ])
  })
})
