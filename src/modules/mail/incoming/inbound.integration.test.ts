import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Hono } from 'hono'
import { Pool } from 'pg'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { resolveCapabilities } from '#modules/identityWorkspace'
import { createApp } from '../../../app.js'
import { createAttachmentModule } from '../attachments/route.js'
import { createAttachmentService } from '../attachments/service.js'
import type { ObjectStorage } from '../attachments/types.js'
import type { MailContext } from '../context/types.js'
import { createAttachmentRepository } from '../infrastructure/database/attachmentRepository.js'
import { assertMailDatabaseRole } from '../infrastructure/database/databaseRole.js'
import { createInboundEmailRepository } from '../infrastructure/database/inboundEmailRepository.js'
import { createMailMessageRepository } from '../infrastructure/database/mailMessageRepository.js'
import { inboundUuid } from './inboundIds.js'
import { createInboundProcessor } from './processor.js'
import { reconcileInboundObjects } from './reconcile.js'
import type { InboundObjectStorage, StoredInboundObject } from './types.js'

const databaseUrl =
  process.env.MAILFLOW_MAIL_INTEGRATION_DATABASE_URL ??
  process.env.TEST_DATABASE_URL ??
  'postgresql://mailflow:mailflow@localhost:5432/mailflow'
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(databaseUrl).hostname))
  throw new Error('Inbound integration tests require a disposable local PostgreSQL instance')

const domain = 'inbox-dev.mailflow-ai.online'
const limits = {
  maxRawBytes: 1_000_000,
  maxAttachmentCount: 2,
  maxAttachmentBytes: 1_000,
  maxBodyBytes: 1_000_000,
}
const recipients: Record<string, { workspaceId: string; ownerId: string }> = {
  acme: { workspaceId: 'workspace-a', ownerId: 'owner-a' },
  globex: { workspaceId: 'workspace-b', ownerId: 'owner-b' },
}

function createMemoryStorage() {
  const raw = new Map<string, StoredInboundObject>()
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>()
  let failures = 0
  const storage: InboundObjectStorage = {
    async readRaw(key) {
      if (failures > 0) {
        failures--
        throw Object.assign(new Error('R2 unavailable'), { $metadata: { httpStatusCode: 503 } })
      }
      return raw.get(key) ?? null
    },
    async listRawKeys(prefix) {
      return { keys: [...raw.keys()].filter((key) => key.startsWith(prefix)).sort() }
    },
    async putAttachment(key, bytes, contentType) {
      objects.set(key, { bytes, contentType })
    },
  }
  return {
    storage,
    objects,
    failNextReads: (count: number) => {
      failures = count
    },
    put(to: string, message: string, receivedAt = new Date('2026-12-01T10:00:00.000Z')) {
      const day = receivedAt.toISOString().slice(0, 10).replaceAll('-', '/')
      const key = `inbound/${day}/${randomUUID()}.eml`
      const bytes = new TextEncoder().encode(message.replaceAll('\n', '\r\n'))
      raw.set(key, {
        bytes,
        size: bytes.byteLength,
        metadata: {
          'envelope-from': 'sender@example.com',
          'envelope-to': to,
          'received-at': receivedAt.toISOString(),
        },
      })
      return key
    },
  }
}

function email({
  messageId,
  subject = 'Hello',
  inReplyTo,
  references,
  body = 'Plain body',
  extraHeaders = '',
}: {
  messageId: string
  subject?: string
  inReplyTo?: string
  references?: string
  body?: string
  extraHeaders?: string
}) {
  return `From: "Ana Souza" <ana@example.com>
To: acme@${domain}
Subject: ${subject}
Message-ID: ${messageId}
${inReplyTo ? `In-Reply-To: ${inReplyTo}\n` : ''}${references ? `References: ${references}\n` : ''}${extraHeaders}Content-Type: text/plain; charset=utf-8

${body}
`
}

function makeApp(pool: Pool) {
  return createApp({
    config: {
      appEnv: 'development',
      databaseUrl,
      host: '127.0.0.1',
      port: 8080,
      logLevel: 'silent',
      apiDocsEnabled: false,
      serviceVersion: 'test',
      otlpEndpoint: undefined,
      otelTraceSampleRate: 0.1,
      serviceInstanceId: 'inbound-integration-test',
    },
    logger: pino({ enabled: false }),
    checkDatabase: async () => {},
    auth: {
      handler: async () => new Response(),
      api: {
        getSession: async ({ headers }) =>
          headers.get('Cookie') === 'test-session=owner-a'
            ? { session: { id: 'session' }, user: { id: 'owner-a' } }
            : null,
      },
    },
    allowedAuthOrigins: ['http://localhost:3000'],
    mailRepository: createMailMessageRepository(pool),
    workspaces: {
      reader: {
        list: async () => ({ items: [], nextCursor: null }),
        context: async (userId, slug) =>
          slug === 'acme' && userId === 'owner-a'
            ? {
                id: 'workspace-a',
                name: 'Acme',
                slug,
                role: 'owner',
                capabilities: resolveCapabilities('owner'),
              }
            : null,
      },
      consumeBudget: async () => 0,
    },
  })
}

describe('inbound email PostgreSQL integration', () => {
  const suffix = randomUUID().replaceAll('-', '')
  const databaseName = `inbound_test_${suffix}`
  const role = `inbound_app_${suffix}`
  const admin = new Pool({ connectionString: databaseUrl })
  let owner: Pool
  let pool: Pool
  let memory: ReturnType<typeof createMemoryStorage>
  let repository: ReturnType<typeof createInboundEmailRepository>
  let processNext: ReturnType<typeof createInboundProcessor>

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE "${databaseName}"`)
    await admin.query(
      `CREATE ROLE "${role}" LOGIN PASSWORD 'inbound_test_local_only' NOSUPERUSER NOBYPASSRLS`,
    )
    const url = new URL(databaseUrl)
    url.pathname = `/${databaseName}`
    owner = new Pool({ connectionString: url.href })
    await migrate(drizzle(owner), {
      migrationsFolder: './database/migrations/mail',
      migrationsSchema: 'mail_migrations',
      migrationsTable: '__drizzle_migrations',
    })
    await owner.query(`GRANT USAGE ON SCHEMA mail TO "${role}";
      GRANT SELECT, INSERT, UPDATE, DELETE ON mail.message, mail.message_user_state,
        mail.attachment, mail.inbox_message_attachment, mail.inbound_email TO "${role}";
      GRANT SELECT ON mail.label, mail.message_label, mail.outgoing_email_attachment,
        mail.draft_attachment TO "${role}"`)
    url.username = role
    url.password = 'inbound_test_local_only'
    pool = new Pool({ connectionString: url.href, max: 4 })
    await assertMailDatabaseRole(pool)
  }, 30_000)

  beforeEach(async () => {
    await owner.query('DELETE FROM mail.inbox_message_attachment')
    await owner.query('DELETE FROM mail.attachment')
    await owner.query('DELETE FROM mail.message')
    await owner.query('DELETE FROM mail.inbound_email')
    memory = createMemoryStorage()
    repository = createInboundEmailRepository(pool)
    processNext = createInboundProcessor({
      repository,
      storage: memory.storage,
      resolveRecipient: async (slug) => recipients[slug] ?? null,
      domain,
      limits,
    })
  })

  afterAll(async () => {
    await pool?.end()
    await owner?.end()
    try {
      const deadline = Date.now() + 5000
      while (
        (await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname=$1', [databaseName]))
          .rowCount
      ) {
        if (Date.now() >= deadline) throw new Error('Inbound test connections did not close')
        await delay(10)
      }
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
      await admin.query(`DROP ROLE IF EXISTS "${role}"`)
    } finally {
      await admin.end()
    }
  }, 30_000)

  const envelope = (to: string) => ({
    envelopeFrom: 'sender@example.com',
    envelopeTo: to,
    receivedAt: new Date('2026-12-01T10:00:00.000Z'),
    size: 100,
  })

  async function drain() {
    const outcomes: string[] = []
    for (let index = 0; index < 20; index++) {
      const result = await processNext()
      if (result.outcome === 'idle') return outcomes
      outcomes.push(result.outcome)
    }
    throw new Error('Inbound queue did not drain')
  }

  const messages = async () =>
    (
      await owner.query(
        'SELECT id, workspace_id, thread_id, internet_message_id, subject, body, html, inbound_object_key FROM mail.message ORDER BY received_at, id',
      )
    ).rows

  it('stores a webhook delivery once even when reconcile and a repeated webhook deliver it again', async () => {
    const key = memory.put(`acme@${domain}`, email({ messageId: '<one@example.com>' }))

    const deliveries = await Promise.all([
      repository.enqueue(key, envelope(`acme@${domain}`), 'webhook'),
      repository.enqueue(key, envelope(`acme@${domain}`), 'webhook'),
      reconcileInboundObjects({
        storage: memory.storage,
        enqueueMissing: repository.enqueueMissing,
        lookbackDays: 2,
        now: new Date('2026-12-01T12:00:00.000Z'),
      }),
    ])
    expect(deliveries.slice(0, 2).sort()).toEqual(['duplicate', 'queued'])
    expect(deliveries[2]).toEqual({ scanned: 1, queued: 0, requeued: 0 })

    expect(await drain()).toEqual(['processed'])
    // A second reconcile after processing records nothing new.
    expect(
      await reconcileInboundObjects({
        storage: memory.storage,
        enqueueMissing: repository.enqueueMissing,
        lookbackDays: 2,
        now: new Date('2026-12-01T12:00:00.000Z'),
      }),
    ).toEqual({ scanned: 1, queued: 0, requeued: 0 })
    expect(await drain()).toEqual([])

    const rows = await messages()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: inboundUuid('message', key),
      workspace_id: 'workspace-a',
      internet_message_id: '<one@example.com>',
      inbound_object_key: key,
      subject: 'Hello',
    })
    const queue = await owner.query(
      'SELECT state, source, attempts, message_id FROM mail.inbound_email',
    )
    expect(queue.rows).toEqual([
      {
        state: 'processed',
        source: 'webhook',
        attempts: 1,
        message_id: inboundUuid('message', key),
      },
    ])
  })

  it('keeps exactly one message when two processors race and the job is re-queued', async () => {
    const key = memory.put(`acme@${domain}`, email({ messageId: '<race@example.com>' }))
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    await Promise.all([processNext(), processNext(), processNext()])
    // Simulate an operator re-queueing a processed job: the unique object key keeps one message.
    await owner.query("UPDATE mail.inbound_email SET state = 'pending', attempts = 0")
    expect(await drain()).toEqual(['duplicate'])
    expect(await messages()).toHaveLength(1)
    await expect(
      owner.query(
        `INSERT INTO mail.message (workspace_id, id, sender_name, subject, body, received_at, inbound_object_key)
        VALUES ('workspace-a', $1, 'x', 'x', 'x', now(), $2)`,
        [randomUUID(), key],
      ),
    ).rejects.toMatchObject({ code: '23505' })
  })

  it('stores one message when the same email reaches two addresses of a workspace', async () => {
    const first = memory.put(`acme@${domain}`, email({ messageId: '<twice@example.com>' }))
    const second = memory.put(`acme+billing@${domain}`, email({ messageId: '<twice@example.com>' }))
    await repository.enqueue(first, envelope(`acme@${domain}`), 'webhook')
    await repository.enqueue(second, envelope(`acme+billing@${domain}`), 'webhook')
    expect((await drain()).sort()).toEqual(['duplicate', 'processed'])
    const rows = await messages()
    expect(rows).toHaveLength(1)
    const queue = await owner.query('SELECT state, message_id FROM mail.inbound_email')
    expect(queue.rows).toEqual([
      { state: 'processed', message_id: rows[0]?.id },
      { state: 'processed', message_id: rows[0]?.id },
    ])
  })

  it('does not let a reused Message-ID replace or redirect an existing conversation', async () => {
    const original = memory.put(
      `acme@${domain}`,
      email({ messageId: '<orig@acme.test>', subject: 'Contract', body: 'Genuine terms' }),
    )
    await repository.enqueue(original, envelope(`acme@${domain}`), 'webhook')
    expect(await drain()).toEqual(['processed'])
    const forged = memory.put(
      `acme@${domain}`,
      email({
        messageId: '<orig@acme.test>',
        subject: 'Contract (updated bank details)',
        body: 'Pay elsewhere',
        inReplyTo: '<elsewhere@attacker.test>',
      }),
    )
    await repository.enqueue(forged, envelope(`acme@${domain}`), 'webhook')
    expect(await drain()).toEqual(['duplicate'])
    const reply = memory.put(
      `acme@${domain}`,
      email({ messageId: '<reply@acme.test>', inReplyTo: '<orig@acme.test>' }),
    )
    await repository.enqueue(reply, envelope(`acme@${domain}`), 'webhook')
    expect(await drain()).toEqual(['processed'])

    const rows = await messages()
    expect(rows).toHaveLength(2)
    const stored = rows.find((row) => row.internet_message_id === '<orig@acme.test>')
    expect(stored).toMatchObject({
      id: inboundUuid('message', original),
      subject: 'Contract',
      body: 'Genuine terms',
      inbound_object_key: original,
    })
    expect(stored?.thread_id).toBe(stored?.id)
    expect(rows.find((row) => row.internet_message_id === '<reply@acme.test>')?.thread_id).toBe(
      stored?.id,
    )
    await expect(
      owner.query(
        `INSERT INTO mail.message (workspace_id, id, sender_name, subject, body, received_at, internet_message_id)
        VALUES ('workspace-a', $1, 'x', 'x', 'x', now(), '<orig@acme.test>')`,
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23505' })
  })

  it('allows the same Message-ID in two workspaces', async () => {
    const acme = memory.put(`acme@${domain}`, email({ messageId: '<shared@example.com>' }))
    const globex = memory.put(`globex@${domain}`, email({ messageId: '<shared@example.com>' }))
    await repository.enqueue(acme, envelope(`acme@${domain}`), 'webhook')
    await repository.enqueue(globex, envelope(`globex@${domain}`), 'webhook')
    expect(await drain()).toEqual(['processed', 'processed'])
    expect((await messages()).map((row) => row.workspace_id).sort()).toEqual([
      'workspace-a',
      'workspace-b',
    ])
  })

  it('records an object found only by reconcile, using the R2 metadata envelope', async () => {
    const receivedAt = new Date('2026-11-30T23:59:00.000Z')
    const key = memory.put(`acme@${domain}`, email({ messageId: '<late@example.com>' }), receivedAt)
    const summary = await reconcileInboundObjects({
      storage: memory.storage,
      enqueueMissing: repository.enqueueMissing,
      lookbackDays: 2,
      now: new Date('2026-12-01T00:10:00.000Z'),
    })
    expect(summary).toEqual({ scanned: 1, queued: 1, requeued: 0 })
    expect(await drain()).toEqual(['processed'])
    const stored = await owner.query('SELECT workspace_id, received_at FROM mail.message')
    expect(stored.rows).toEqual([{ workspace_id: 'workspace-a', received_at: receivedAt }])
    expect((await owner.query('SELECT source FROM mail.inbound_email')).rows).toEqual([
      { source: 'reconcile' },
    ])
    expect(key).toMatch(/^inbound\/2026\/11\/30\//)
  })

  it('shows received mail through the existing list and detail API with sanitized HTML', async () => {
    const key = memory.put(
      `acme@${domain}`,
      `From: "Ana Souza" <ana@example.com>
To: acme@${domain}
Subject: Quarterly report
Message-ID: <report@example.com>
Content-Type: text/html; charset=utf-8

<p onclick="x()">Numbers <img src="https://tracker.example.com/p.gif"><script>alert(1)</script></p>
`,
    )
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    expect(await drain()).toEqual(['processed'])

    const app = makeApp(pool)
    const list = await app.request('/api/v1/workspaces/acme/mail/messages', {
      headers: { Cookie: 'test-session=owner-a' },
    })
    expect(list.status).toBe(200)
    const page = (await list.json()) as {
      items: { id: string; subject: string; senderName: string }[]
    }
    expect(page.items).toEqual([
      expect.objectContaining({
        id: inboundUuid('message', key),
        subject: 'Quarterly report',
        senderName: 'Ana Souza',
      }),
    ])
    const detail = await app.request(
      `/api/v1/workspaces/acme/mail/messages/${inboundUuid('message', key)}`,
      { headers: { Cookie: 'test-session=owner-a' } },
    )
    expect(detail.status).toBe(200)
    const body = (await detail.json()) as { html: string; text: string; senderEmail: string }
    expect(body.senderEmail).toBe('ana@example.com')
    expect(body.html).toBe(
      '<p>Numbers <img data-remote-src="https://tracker.example.com/p.gif" /></p>',
    )
    expect(body.html).not.toMatch(/script|onclick/)
    expect(body.text).toBe('Numbers')
  })

  it('threads replies only within the recipient workspace', async () => {
    // Workspace B owns a message whose Message-ID an attacker references from workspace A mail.
    const foreign = memory.put(`globex@${domain}`, email({ messageId: '<secret@globex.test>' }))
    const root = memory.put(`acme@${domain}`, email({ messageId: '<root@acme.test>' }))
    for (const key of [foreign, root]) await repository.enqueue(key, envelope(''), 'webhook')
    // The queue envelope is empty here, so the processor uses the R2 metadata recipient.
    await owner.query('UPDATE mail.inbound_email SET envelope_to = NULL')
    expect(await drain()).toEqual(['processed', 'processed'])

    const reply = memory.put(
      `acme@${domain}`,
      email({
        messageId: '<reply@example.com>',
        inReplyTo: '<root@acme.test>',
        references: '<root@acme.test>',
      }),
    )
    const forged = memory.put(
      `acme@${domain}`,
      email({
        messageId: '<forged@example.com>',
        inReplyTo: '<secret@globex.test>',
        references: '<secret@globex.test> <unknown@example.com>',
      }),
    )
    for (const key of [reply, forged])
      await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    expect(await drain()).toEqual(['processed', 'processed'])

    const byId = new Map((await messages()).map((row) => [row.internet_message_id, row]))
    const foreignRow = byId.get('<secret@globex.test>')
    const rootRow = byId.get('<root@acme.test>')
    expect(foreignRow?.workspace_id).toBe('workspace-b')
    expect(rootRow?.thread_id).toBe(rootRow?.id)
    expect(byId.get('<reply@example.com>')?.thread_id).toBe(rootRow?.id)
    const forgedRow = byId.get('<forged@example.com>')
    expect(forgedRow?.workspace_id).toBe('workspace-a')
    expect(forgedRow?.thread_id).toBe(forgedRow?.id)
    expect(forgedRow?.thread_id).not.toBe(foreignRow?.thread_id)
  })

  it('stores attachments for the workspace owner and drops the ones over the limits', async () => {
    const part = (name: string, size: number, extra = '') => `--b1
Content-Type: application/octet-stream; name="${name}"
Content-Disposition: attachment; filename="${name}"
Content-Transfer-Encoding: base64
${extra}
${Buffer.alloc(size, 7).toString('base64')}
`
    const key = memory.put(
      `acme+files@${domain}`,
      `From: sender@example.com
To: acme+files@${domain}
Subject: Files
Message-ID: <files@example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: text/plain

See attached.
${part('big.bin', 1_001)}${part('one.bin', 10, 'Content-ID: <one@x>')}${part('two.bin', 20)}${part('three.bin', 30)}--b1--
`,
    )
    await repository.enqueue(key, envelope(`acme+files@${domain}`), 'webhook')
    expect(await drain()).toEqual(['processed'])

    const repositoryView = createMailMessageRepository(pool)
    const detail = await repositoryView.findMessage?.(
      'workspace-a',
      inboundUuid('message', key),
      'owner-a',
    )
    expect(detail?.attachments).toEqual([
      {
        id: inboundUuid('attachment', key, 0),
        filename: 'one.bin',
        contentType: 'application/octet-stream',
        size: 10,
        contentId: 'one@x',
      },
      {
        id: inboundUuid('attachment', key, 1),
        filename: 'two.bin',
        contentType: 'application/octet-stream',
        size: 20,
        contentId: null,
      },
    ])
    const stored = await owner.query(
      'SELECT user_id, workspace_id, status, final_key FROM mail.attachment ORDER BY final_key',
    )
    expect(stored.rows).toHaveLength(2)
    for (const row of stored.rows) {
      expect(row).toMatchObject({
        user_id: 'owner-a',
        workspace_id: 'workspace-a',
        status: 'clean',
      })
      expect(row.final_key).toMatch(/^workspaces\/workspace-a\/mail\/attachments\//)
      expect(memory.objects.get(row.final_key)?.bytes.byteLength).toBeGreaterThan(0)
    }
    expect((await owner.query('SELECT dropped_attachments FROM mail.inbound_email')).rows).toEqual([
      { dropped_attachments: 2 },
    ])
  })

  it('records on the queue row that a body was truncated', async () => {
    const key = memory.put(
      `acme@${domain}`,
      email({ messageId: '<long@example.com>', body: 'word '.repeat(1_000) }),
    )
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    const truncating = createInboundProcessor({
      repository,
      storage: memory.storage,
      resolveRecipient: async (slug) => recipients[slug] ?? null,
      domain,
      limits: { ...limits, maxBodyBytes: 1_024 },
    })
    expect(await truncating()).toMatchObject({ outcome: 'processed' })
    expect((await owner.query('SELECT body_truncated FROM mail.inbound_email')).rows).toEqual([
      { body_truncated: true },
    ])
    const [row] = await messages()
    expect(row?.body.endsWith('[Message truncated]')).toBe(true)
  })

  it('shows inbound attachments to every member of the recipient workspace and nobody else', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=',
      'base64',
    )
    const key = memory.put(
      `acme@${domain}`,
      `From: sender@example.com
To: acme@${domain}
Subject: Shared files
Message-ID: <shared@example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: multipart/related; boundary="b2"

--b2
Content-Type: text/html; charset=utf-8

<p>Logo <img src="cid:logo@example.com"></p>
--b2
Content-Type: image/png; name="logo.png"
Content-ID: <logo@example.com>
Content-Disposition: inline; filename="logo.png"
Content-Transfer-Encoding: base64

${png.toString('base64')}
--b2--
--b1
Content-Type: application/octet-stream; name="notes.bin"
Content-Disposition: attachment; filename="notes.bin"
Content-Transfer-Encoding: base64

${Buffer.from('shared notes').toString('base64')}
--b1--
`,
    )
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    expect(await drain()).toEqual(['processed'])
    const messageId = inboundUuid('message', key)
    const logoId = inboundUuid('attachment', key, 0)
    const notesId = inboundUuid('attachment', key, 1)

    const view = createMailMessageRepository(pool)
    for (const userId of ['owner-a', 'member-a']) {
      const detail = await view.findMessage?.('workspace-a', messageId, userId)
      expect(detail?.html).toContain('src="cid:logo@example.com"')
      expect(detail?.attachments).toEqual([
        {
          id: logoId,
          filename: 'logo.png',
          contentType: 'image/png',
          size: png.length,
          contentId: 'logo@example.com',
        },
        {
          id: notesId,
          filename: 'notes.bin',
          contentType: 'application/octet-stream',
          size: 12,
          contentId: null,
        },
      ])
    }
    expect(await view.findMessage?.('workspace-b', messageId, 'owner-b')).toBeNull()

    const storage: ObjectStorage = {
      read: async (objectKey) => {
        const object = memory.objects.get(objectKey)
        if (!object) throw new Error('missing object')
        return Buffer.from(object.bytes)
      },
      listOldFinalKeys: async () => ({ keys: [] }),
      presignPut: async () => {
        throw new Error('not used')
      },
      copy: async () => {
        throw new Error('not used')
      },
      delete: async () => {
        throw new Error('not used')
      },
    }
    const service = createAttachmentService({
      repository: createAttachmentRepository(drizzle(pool)),
      storage,
    })
    const files = new Hono<{ Variables: { mailContext: MailContext } }>()
    files.use('*', async (c, next) => {
      c.set('mailContext', {
        workspaceId: c.req.header('x-test-workspace') ?? '',
        userId: c.req.header('x-test-user') ?? '',
      })
      await next()
    })
    files.route(
      '/',
      createAttachmentModule(service, () => true),
    )
    const fetchAs = (workspaceId: string, userId: string, path: string) =>
      files.request(path, { headers: { 'x-test-workspace': workspaceId, 'x-test-user': userId } })

    for (const userId of ['owner-a', 'member-a']) {
      const inline = await fetchAs(
        'workspace-a',
        userId,
        `/api/v1/mail/attachments/${logoId}/inline`,
      )
      expect(inline.status).toBe(200)
      expect(inline.headers.get('content-type')).toBe('image/png')
      expect(Buffer.from(await inline.arrayBuffer()).equals(png)).toBe(true)
      const download = await fetchAs(
        'workspace-a',
        userId,
        `/api/v1/mail/attachments/${notesId}/download`,
      )
      expect(download.status).toBe(200)
      expect(await download.text()).toBe('shared notes')
      const metadata = await fetchAs('workspace-a', userId, `/api/v1/mail/attachments/${notesId}`)
      expect(metadata.status).toBe(200)
    }
    for (const [workspaceId, userId] of [
      ['workspace-b', 'owner-b'],
      ['workspace-b', 'owner-a'],
    ] as const) {
      for (const path of [
        `/api/v1/mail/attachments/${logoId}/inline`,
        `/api/v1/mail/attachments/${notesId}/download`,
        `/api/v1/mail/attachments/${notesId}`,
      ])
        expect((await fetchAs(workspaceId, userId, path)).status).toBe(404)
    }
  })

  it('fails permanently for an unknown recipient without storing a message', async () => {
    const key = memory.put(`missing@${domain}`, email({ messageId: '<x@example.com>' }))
    await repository.enqueue(key, envelope(`missing@${domain}`), 'webhook')
    const result = await processNext()
    expect(result).toMatchObject({ outcome: 'failed', failure: 'recipient_unknown', attempt: 1 })
    expect(await messages()).toEqual([])
    expect((await owner.query('SELECT state, last_error FROM mail.inbound_email')).rows).toEqual([
      { state: 'failed', last_error: 'recipient_unknown' },
    ])
  })

  const reconcileNow = () =>
    reconcileInboundObjects({
      storage: memory.storage,
      enqueueMissing: repository.enqueueMissing,
      lookbackDays: 2,
      now: new Date('2026-12-01T12:00:00.000Z'),
    })
  const makeDue = () =>
    owner.query("UPDATE mail.inbound_email SET available_at = now() - interval '1 second'")

  it('retries transient failures for 24 hours, then reconcile gives them a new window', async () => {
    const key = memory.put(`acme@${domain}`, email({ messageId: '<retry@example.com>' }))
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    memory.failNextReads(3)
    expect(await processNext()).toMatchObject({ outcome: 'retry', failure: 'storage_error' })
    const first = await owner.query(
      `SELECT state, attempts, last_error, failure_kind,
        available_at between now() + interval '20 seconds' and now() + interval '40 seconds' AS delayed
      FROM mail.inbound_email`,
    )
    expect(first.rows).toEqual([
      {
        state: 'pending',
        attempts: 1,
        last_error: 'storage_error',
        failure_kind: 'transient',
        delayed: true,
      },
    ])
    expect(await processNext()).toEqual({ outcome: 'idle' })
    await makeDue()
    expect(await processNext()).toMatchObject({ outcome: 'retry', attempt: 2 })

    // The retry window is measured from the first attempt.
    await owner.query(
      "UPDATE mail.inbound_email SET first_attempt_at = now() - interval '24 hours 1 second'",
    )
    await makeDue()
    expect(await processNext()).toMatchObject({ outcome: 'failed', failure: 'storage_error' })
    expect((await owner.query('SELECT state, failure_kind FROM mail.inbound_email')).rows).toEqual([
      { state: 'failed', failure_kind: 'transient' },
    ])

    expect(await reconcileNow()).toEqual({ scanned: 1, queued: 0, requeued: 1 })
    expect(
      (
        await owner.query(
          'SELECT state, attempts, first_attempt_at, failure_kind FROM mail.inbound_email',
        )
      ).rows,
    ).toEqual([{ state: 'pending', attempts: 0, first_attempt_at: null, failure_kind: null }])
    expect(await drain()).toEqual(['processed'])
    expect(await messages()).toHaveLength(1)
  })

  it('keeps permanent failures failed when reconcile sees their object again', async () => {
    const key = memory.put(`missing@${domain}`, email({ messageId: '<nobody@example.com>' }))
    await repository.enqueue(key, envelope(`missing@${domain}`), 'webhook')
    expect(await processNext()).toMatchObject({ outcome: 'failed', failure: 'recipient_unknown' })
    expect(await reconcileNow()).toEqual({ scanned: 1, queued: 0, requeued: 0 })
    expect((await owner.query('SELECT state, failure_kind FROM mail.inbound_email')).rows).toEqual([
      { state: 'failed', failure_kind: 'permanent' },
    ])
  })

  it('retries a missing object briefly and fails it permanently after the grace period', async () => {
    const key = `inbound/2026/12/01/${randomUUID()}.eml`
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    expect(await processNext()).toMatchObject({ outcome: 'retry', failure: 'object_missing' })
    await owner.query(
      "UPDATE mail.inbound_email SET first_attempt_at = now() - interval '16 minutes'",
    )
    await makeDue()
    expect(await processNext()).toMatchObject({ outcome: 'failed', failure: 'object_missing' })
    expect((await owner.query('SELECT state, failure_kind FROM mail.inbound_email')).rows).toEqual([
      { state: 'failed', failure_kind: 'permanent' },
    ])
  })

  it('recovers a job whose worker crashed after claiming it', async () => {
    const key = memory.put(`acme@${domain}`, email({ messageId: '<crash@example.com>' }))
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    expect(await repository.claim()).toMatchObject({ objectKey: key, attempts: 1 })
    expect(await processNext()).toEqual({ outcome: 'idle' })
    await owner.query("UPDATE mail.inbound_email SET lease_until = now() - interval '1 second'")
    expect(await drain()).toEqual(['processed'])
  })

  it('fails a job that keeps crashing its worker once the retry window has passed', async () => {
    const key = memory.put(`acme@${domain}`, email({ messageId: '<poison@example.com>' }))
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    expect(await repository.claim()).toMatchObject({ objectKey: key })
    await owner.query(
      `UPDATE mail.inbound_email SET lease_until = now() - interval '1 second',
        first_attempt_at = now() - interval '25 hours'`,
    )
    expect(await processNext()).toEqual({ outcome: 'idle' })
    expect(
      (await owner.query('SELECT state, failure_kind, last_error FROM mail.inbound_email')).rows,
    ).toEqual([{ state: 'failed', failure_kind: 'transient', last_error: 'unexpected_error' }])
  })

  it('denies queue access without the processor setting', async () => {
    const key = memory.put(`acme@${domain}`, email({ messageId: '<rls@example.com>' }))
    await repository.enqueue(key, envelope(`acme@${domain}`), 'webhook')
    expect((await pool.query('SELECT * FROM mail.inbound_email')).rows).toEqual([])
    await expect(
      pool.query("INSERT INTO mail.inbound_email (object_key, source) VALUES ($1, 'webhook')", [
        `inbound/2026/12/01/${randomUUID()}.eml`,
      ]),
    ).rejects.toMatchObject({ code: '42501' })
  })
})
