import pino from 'pino'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createApp } from './app.js'
import { createDatabase } from './db/database.js'

const database = createDatabase('memory://')
const options = {
  database,
  frontendOrigin: 'http://127.0.0.1:5003',
  environment: 'test',
  sessionTtlHours: 8,
  logger: pino({ level: 'silent' }),
}

// Boot the embedded database in a hook. Created but not awaited, its start-up (seconds of synchronous WebAssembly
// work) lands inside whichever test runs first and counts against that test's 5 s limit.
beforeAll(async () => database.initialize())
afterAll(async () => database.close())
afterEach(() => vi.unstubAllEnvs())

it.each(['/health', '/api/v1/version'])('rejects an unlisted Host before handling %s', async (path) => {
  vi.stubEnv('RETAILFLOW_ALLOWED_HOSTS', undefined)
  const response = await request(createApp(options)).get(path).set('Host', 'evil.example').expect(421)
  expect(response.body).toEqual({ code: 'HOST_NOT_ALLOWED' })
  expect(response.headers['cache-control']).toBe('no-store')
  expect(response.headers['x-content-type-options']).toBeUndefined()
})

it.each(['127.0.0.1:5004', 'localhost:5004', 'LOCALHOST', '[::1]:5004'])('accepts loopback Host %s', async (host) => {
  vi.stubEnv('RETAILFLOW_ALLOWED_HOSTS', undefined)
  await request(createApp(options)).get('/health').set('Host', host).expect(200)
})

it('accepts explicitly configured hostnames independently of their port', async () => {
  vi.stubEnv('RETAILFLOW_ALLOWED_HOSTS', ' register.example.test , [2001:db8::1] ')
  await request(createApp(options)).get('/health').set('Host', 'REGISTER.example.test:5504').expect(200)
  await request(createApp(options)).get('/health').set('Host', '[2001:db8::1]').expect(200)
  await request(createApp(options)).get('/health').set('Host', 'localhost:5004').expect(200)
})

it.each(['localhost:70000', 'localhost,other', 'localhost@other', 'localhost.other'])(
  'rejects a malformed or unlisted Host (%j)',
  async (host) => {
    vi.stubEnv('RETAILFLOW_ALLOWED_HOSTS', undefined)
    await request(createApp(options)).get('/health').set('Host', host).expect(421)
  },
)

it.each(['*', '', 'api.example.test,', 'a..example.test', 'api.example.test:5004', 'https://api.example.test'])(
  'rejects invalid Host configuration at startup (%j)',
  (setting) => {
    vi.stubEnv('RETAILFLOW_ALLOWED_HOSTS', setting)
    expect(() => createApp(options)).toThrow('Invalid RETAILFLOW_ALLOWED_HOSTS')
  },
)
