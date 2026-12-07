import { createDatabase, type RetailDatabase } from '../db/database.js'

// Booting the embedded PostgreSQL costs 1.5 to 3 s (WebAssembly start-up and initdb) even on an idle machine,
// against 0.1 s for the migrations and seed. A test file opens one database for all of its tests and returns it
// to the freshly seeded state before each test, instead of booting one per test and risking the 10 s hook limit
// on a loaded machine.

/** Opens an initialized, seeded in-memory database. Call once per test file, in beforeAll. */
export async function openSharedTestDatabase(): Promise<RetailDatabase> {
  const database = createDatabase('memory://')
  await database.initialize()
  return database
}

/**
 * Returns a database from openSharedTestDatabase to the state a new one has: every table except the migration
 * ledger is emptied, then the demo stores, users and products are seeded again. The table list is read from the
 * catalog, so tables added by later migrations are cleared without changing this file.
 */
export async function resetSharedTestDatabase(database: RetailDatabase): Promise<void> {
  const { rows } = await database.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
  )
  const tables = rows.map(({ tablename }) => `"${tablename}"`).join(', ')
  await database.exec(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`)
  await database.initialize()
}
