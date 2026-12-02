import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createWorkspaceTestFixture } from './fixtures.test-support.js'
import {
  assertInboundRecipientDatabaseRole,
  createInboundRecipientResolver,
} from './inboundRecipients.js'
import { createRequestBudget } from './requestBudget.js'

describe('inbound recipient authority', () => {
  let fixture: Awaited<ReturnType<typeof createWorkspaceTestFixture>>
  beforeAll(async () => {
    fixture = await createWorkspaceTestFixture()
  }, 30000)
  afterAll(async () => {
    if (fixture) await fixture.close()
  })

  it('resolves an exact workspace slug to the workspace and its owner without a session', async () => {
    const resolve = createInboundRecipientResolver(fixture.pool)
    expect(await resolve(fixture.acmeSlug)).toEqual({
      workspaceId: fixture.acme,
      ownerId: fixture.userId,
    })
    expect(await resolve(fixture.northwindSlug)).toEqual({
      workspaceId: fixture.northwind,
      ownerId: fixture.otherId,
    })
  })

  it('returns nothing for unknown, partial, wildcard or malformed slugs', async () => {
    const resolve = createInboundRecipientResolver(fixture.pool)
    for (const slug of [
      'missing-workspace',
      fixture.acmeSlug.slice(0, -1),
      `${fixture.acmeSlug.slice(0, 4)}%`,
      fixture.acmeSlug.toUpperCase(),
      `${fixture.acmeSlug}'--`,
      '',
      'a'.repeat(64),
    ])
      expect(await resolve(slug)).toBeNull()
  })

  it('keeps direct table reads denied for the runtime role', async () => {
    expect(
      (await fixture.pool.query('select * from identity_workspace.organization')).rows,
    ).toEqual([])
  })

  it('verifies the privileged function grant and rejects the owner role', async () => {
    await assertInboundRecipientDatabaseRole(fixture.pool)
    await expect(assertInboundRecipientDatabaseRole(fixture.admin)).rejects.toThrow('Inbound email')
  })

  it('limits a shared request budget across instances within one minute', async () => {
    const key = `inbound-test:${randomUUID()}`
    const first = createRequestBudget(fixture.pool, key, 5)
    const second = createRequestBudget(fixture.pool, key, 5)
    try {
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, (_, index) => (index % 2 ? first : second)()),
      )
      expect(outcomes.filter((wait) => wait === 0)).toHaveLength(5)
      expect(outcomes.filter((wait) => wait > 0 && wait <= 60)).toHaveLength(3)
    } finally {
      await fixture.admin.query('delete from identity_workspace.rate_limit where key = $1', [key])
    }
  })
})
