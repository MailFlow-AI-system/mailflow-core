import { describe, expect, it, vi } from 'vitest'
import { createInboundProcessor } from './processor.js'
import type { InboundJob, StoredInboundObject } from './types.js'

const first = new Date('2026-12-01T10:00:00.000Z')
const minute = 60_000
const domain = 'inbox.mailflow-ai.online'
const limits = {
  maxRawBytes: 100_000,
  maxAttachmentCount: 2,
  maxAttachmentBytes: 1_000,
  maxBodyBytes: 10_000,
}
const raw: StoredInboundObject = {
  bytes: new TextEncoder().encode('From: a@example.com\r\nSubject: x\r\n\r\nbody\r\n'),
  size: 40,
  metadata: {},
}

function setup({
  read = async (): Promise<StoredInboundObject | null> => raw,
  recipient = { workspaceId: 'workspace-a', ownerId: 'owner-a' } as {
    workspaceId: string
    ownerId: string
  } | null,
  elapsed = 0,
  attempts = 1,
} = {}) {
  const job: InboundJob = {
    id: 'job-1',
    objectKey: 'inbound/2026/12/01/0b6f2c1e-3d4a-4f5b-9c6d-7e8f9a0b1c2d.eml',
    envelopeFrom: 'a@example.com',
    envelopeTo: `acme@${domain}`,
    receivedAt: first,
    attempts,
    firstAttemptAt: first,
    leaseToken: 'lease',
  }
  const fail = vi.fn(
    async (_job: InboundJob, _code: string, _kind: string, retryAt: Date | null) =>
      retryAt ? ('pending' as const) : ('failed' as const),
  )
  const process = createInboundProcessor({
    repository: {
      claim: async () => job,
      store: async () => 'processed',
      fail,
    },
    storage: { readRaw: vi.fn(read), putAttachment: async () => {} },
    resolveRecipient: async () => recipient,
    domain,
    limits,
    now: () => new Date(first.getTime() + elapsed),
  })
  return { process, fail, job }
}

describe('inbound processor failure handling', () => {
  it('retries a storage failure as transient with backoff', async () => {
    const { process, fail, job } = setup({
      read: async () => {
        throw Object.assign(new Error('R2 down'), { $metadata: {} })
      },
      elapsed: 5 * minute,
      attempts: 3,
    })
    expect(await process()).toMatchObject({ outcome: 'retry', failure: 'storage_error' })
    expect(fail).toHaveBeenCalledWith(
      job,
      'storage_error',
      'transient',
      new Date(first.getTime() + 5 * minute + 120_000),
    )
  })

  it('gives up on a transient failure only after the 24 hour window', async () => {
    const failing = async () => {
      throw Object.assign(new Error('R2 down'), { $metadata: {} })
    }
    expect(await setup({ read: failing, elapsed: 23 * 60 * minute }).process()).toMatchObject({
      outcome: 'retry',
    })
    const late = setup({ read: failing, elapsed: 24 * 60 * minute })
    expect(await late.process()).toMatchObject({ outcome: 'failed', failure: 'storage_error' })
    expect(late.fail).toHaveBeenCalledWith(late.job, 'storage_error', 'transient', null)
  })

  it('fails an unknown recipient permanently on the first attempt', async () => {
    const { process, fail, job } = setup({ recipient: null })
    expect(await process()).toMatchObject({ outcome: 'failed', failure: 'recipient_unknown' })
    expect(fail).toHaveBeenCalledWith(job, 'recipient_unknown', 'permanent', null)
  })

  it('retries a missing object during the first minutes and fails it permanently afterwards', async () => {
    const early = setup({ read: async () => null, elapsed: 14 * minute })
    expect(await early.process()).toMatchObject({ outcome: 'retry', failure: 'object_missing' })
    expect(early.fail.mock.calls[0]?.[2]).toBe('transient')
    const late = setup({ read: async () => null, elapsed: 15 * minute })
    expect(await late.process()).toMatchObject({ outcome: 'failed', failure: 'object_missing' })
    expect(late.fail).toHaveBeenCalledWith(late.job, 'object_missing', 'permanent', null)
  })
})
