// @vitest-environment node
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const require = createRequire(import.meta.url)
const { app } = require('../../index.cjs')
const axios = require('axios')
let server: Server
let origin: string

beforeAll(async () => {
  server = await new Promise<Server>(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

it.each([
  {}, { email: {}, password: 'fixture' }, { email: 'student@example.test', password: {} },
  { email: ' ', password: 'fixture' }, { email: 'student@example.test', password: 'x'.repeat(4097) },
])('rejects malformed login payloads before contacting SRM: %j', async body => {
  const response = await fetch(`${origin}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  expect(response.status).toBe(400)
  expect((await response.json()).reason).toBe('missing_credentials')
})

it('forwards download query parameters while keeping auth in the header', async () => {
  vi.stubEnv('ARCH_ALLOW_DEV_AUTH', '1')
  const seeded = await (await fetch(`${origin}/auth/dev/seed`, { method: 'POST' })).json()
  const upstream = vi.spyOn(axios, 'get').mockResolvedValue({
    status: 200, headers: { 'content-type': 'image/png' }, data: Buffer.from('fixture-image'),
  })
  const response = await fetch(`${origin}/proxy/report/Photo/download-file?filepath=fixture&digestValue=proof`, {
    headers: { 'X-Session-Token': seeded.sessionToken },
  })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('fixture-image')
  expect(upstream.mock.calls[0][0]).toBe('https://academia.srmist.edu.in/srm_university/academia-academic-services/report/Photo/download-file?filepath=fixture&digestValue=proof')
})
