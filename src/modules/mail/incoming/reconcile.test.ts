import { describe, expect, it, vi } from 'vitest'
import { reconcileInboundObjects } from './reconcile.js'

const key = (day: string, suffix: string) =>
  `inbound/2026/12/${day}/0b6f2c1e-3d4a-4f5b-9c6d-7e8f9a0b1c${suffix}.eml`

describe('inbound reconcile', () => {
  it('lists each recent UTC day prefix and enqueues only well-formed raw keys', async () => {
    const pages: Record<string, { keys: string[]; nextCursor?: string }[]> = {
      'inbound/2026/12/01/': [
        { keys: [key('01', 'aa'), 'inbound/2026/12/01/notes.txt'], nextCursor: 'next' },
        { keys: [key('01', 'bb')] },
      ],
      'inbound/2026/11/30/': [{ keys: [key('30', 'cc')] }],
    }
    const listRawKeys = vi.fn(async (prefix: string, cursor?: string) => {
      const list = pages[prefix] ?? [{ keys: [] }]
      return list[cursor ? 1 : 0] ?? { keys: [] }
    })
    const enqueueMissing = vi.fn(async (keys: string[]) => ({
      queued: keys.length - 1,
      requeued: 0,
    }))

    const summary = await reconcileInboundObjects({
      storage: { listRawKeys },
      enqueueMissing,
      lookbackDays: 2,
      now: new Date('2026-12-01T00:30:00.000Z'),
    })

    expect(listRawKeys.mock.calls).toEqual([
      ['inbound/2026/12/01/', undefined],
      ['inbound/2026/12/01/', 'next'],
      ['inbound/2026/11/30/', undefined],
    ])
    expect(enqueueMissing.mock.calls).toEqual([
      [[key('01', 'aa')]],
      [[key('01', 'bb')]],
      [[key('30', 'cc')]],
    ])
    expect(summary).toEqual({ scanned: 3, queued: 0, requeued: 0 })
  })

  it('stops paging a day after the page budget and reports the unfinished prefix', async () => {
    const listRawKeys = vi.fn(async () => ({ keys: [], nextCursor: 'more' }))
    const onPageLimit = vi.fn()
    await reconcileInboundObjects({
      storage: { listRawKeys },
      enqueueMissing: async () => ({ queued: 0, requeued: 0 }),
      lookbackDays: 1,
      now: new Date('2026-12-01T00:00:00.000Z'),
      maxPagesPerDay: 3,
      onPageLimit,
    })
    expect(listRawKeys).toHaveBeenCalledTimes(3)
    expect(onPageLimit).toHaveBeenCalledExactlyOnceWith('inbound/2026/12/01/')
  })

  it('does not report the page limit when a day fits in its budget', async () => {
    const onPageLimit = vi.fn()
    await reconcileInboundObjects({
      storage: { listRawKeys: async () => ({ keys: [] }) },
      enqueueMissing: async () => ({ queued: 0, requeued: 0 }),
      lookbackDays: 2,
      maxPagesPerDay: 1,
      onPageLimit,
    })
    expect(onPageLimit).not.toHaveBeenCalled()
  })
})
