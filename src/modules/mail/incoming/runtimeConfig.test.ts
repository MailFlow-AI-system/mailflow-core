import { describe, expect, it } from 'vitest'
import { loadInboundEmailConfig } from './runtimeConfig.js'

const secret = 'inbound-webhook-secret-for-tests-0123456789'
const enabled = {
  INBOUND_EMAIL_ENABLED: 'true',
  INBOUND_WEBHOOK_SECRET: secret,
  INBOUND_EMAIL_DOMAIN: 'inbox-dev.mailflow-ai.online',
}

describe('inbound email runtime config', () => {
  it('is disabled by default and ignores the other inbound variables', () => {
    expect(loadInboundEmailConfig({}, 'api')).toEqual({ enabled: false })
    expect(
      loadInboundEmailConfig(
        { INBOUND_EMAIL_ENABLED: 'false', INBOUND_WEBHOOK_SECRET: 'x' },
        'api',
      ),
    ).toEqual({ enabled: false })
  })

  it('rejects an enable flag that is not exactly true or false', () => {
    for (const value of ['TRUE', '1', 'yes', ''])
      expect(() =>
        loadInboundEmailConfig({ ...enabled, INBOUND_EMAIL_ENABLED: value }, 'api'),
      ).toThrow()
  })

  it('loads safe defaults for every limit when enabled', () => {
    expect(loadInboundEmailConfig(enabled, 'api')).toEqual({
      enabled: true,
      webhookSecret: secret,
      domain: 'inbox-dev.mailflow-ai.online',
      limits: {
        maxRawBytes: 25 * 1024 * 1024,
        maxAttachmentCount: 20,
        maxAttachmentBytes: 10_000_000,
        maxBodyBytes: 1_000_000,
      },
      addressChecksPerMinute: 600,
      reconcileIntervalMs: 600_000,
      reconcileLookbackDays: 2,
    })
  })

  it('accepts explicit limits inside their bounds', () => {
    expect(
      loadInboundEmailConfig(
        {
          ...enabled,
          INBOUND_EMAIL_DOMAIN: 'INBOX.mailflow-ai.online',
          INBOUND_MAX_RAW_BYTES: '1048576',
          INBOUND_MAX_ATTACHMENTS: '3',
          INBOUND_MAX_ATTACHMENT_BYTES: '500000',
          INBOUND_MAX_BODY_BYTES: '200000',
          INBOUND_ADDRESS_CHECKS_PER_MINUTE: '60',
          INBOUND_RECONCILE_INTERVAL_SECONDS: '120',
          INBOUND_RECONCILE_LOOKBACK_DAYS: '7',
        },
        'api',
      ),
    ).toMatchObject({
      domain: 'inbox.mailflow-ai.online',
      limits: {
        maxRawBytes: 1_048_576,
        maxAttachmentCount: 3,
        maxAttachmentBytes: 500_000,
        maxBodyBytes: 200_000,
      },
      addressChecksPerMinute: 60,
      reconcileIntervalMs: 120_000,
      reconcileLookbackDays: 7,
    })
  })

  it.each([
    ['INBOUND_WEBHOOK_SECRET', undefined],
    ['INBOUND_WEBHOOK_SECRET', ''],
    ['INBOUND_WEBHOOK_SECRET', 'too-short-secret'],
    ['INBOUND_WEBHOOK_SECRET', 'replace-with-a-unique-32-character-minimum-secret'],
    ['INBOUND_EMAIL_DOMAIN', undefined],
    ['INBOUND_EMAIL_DOMAIN', ''],
    ['INBOUND_EMAIL_DOMAIN', 'localhost'],
    ['INBOUND_EMAIL_DOMAIN', 'https://inbox.mailflow-ai.online'],
    ['INBOUND_EMAIL_DOMAIN', 'acme@inbox.mailflow-ai.online'],
    ['INBOUND_EMAIL_DOMAIN', '*.mailflow-ai.online'],
    ['INBOUND_MAX_RAW_BYTES', '0'],
    ['INBOUND_MAX_RAW_BYTES', String(25 * 1024 * 1024 + 1)],
    ['INBOUND_MAX_RAW_BYTES', 'lots'],
    ['INBOUND_MAX_ATTACHMENTS', '-1'],
    ['INBOUND_MAX_ATTACHMENTS', '101'],
    ['INBOUND_MAX_ATTACHMENT_BYTES', '10000001'],
    ['INBOUND_MAX_ATTACHMENT_BYTES', '1.5'],
    ['INBOUND_MAX_BODY_BYTES', '1023'],
    ['INBOUND_MAX_BODY_BYTES', '5000001'],
    ['INBOUND_MAX_BODY_BYTES', '1e6'],
    ['INBOUND_ADDRESS_CHECKS_PER_MINUTE', '0'],
    ['INBOUND_RECONCILE_INTERVAL_SECONDS', '59'],
    ['INBOUND_RECONCILE_LOOKBACK_DAYS', '0'],
    ['INBOUND_RECONCILE_LOOKBACK_DAYS', '32'],
  ])('fails fast when enabled and %s is %j', (name, value) => {
    const environment: Record<string, string | undefined> = { ...enabled, [name]: value }
    if (value === undefined) delete environment[name]
    expect(() => loadInboundEmailConfig(environment, 'api')).toThrow(/inbound email/i)
  })

  it('never echoes the secret in the failure message', () => {
    try {
      loadInboundEmailConfig({ ...enabled, INBOUND_WEBHOOK_SECRET: 'short-secret-value' }, 'api')
      expect.unreachable()
    } catch (error) {
      expect(String(error)).not.toContain('short-secret-value')
    }
  })

  describe('worker service', () => {
    const { INBOUND_WEBHOOK_SECRET: _secret, ...withoutSecret } = enabled

    it('starts without the webhook secret, which only the API verifies', () => {
      const config = loadInboundEmailConfig(withoutSecret, 'worker')
      expect(config).toMatchObject({ enabled: true, domain: 'inbox-dev.mailflow-ai.online' })
      expect(config).not.toHaveProperty('webhookSecret')
    })

    it('never keeps a secret that happens to be set', () => {
      expect(loadInboundEmailConfig(enabled, 'worker')).not.toHaveProperty('webhookSecret')
      expect(
        loadInboundEmailConfig({ ...withoutSecret, INBOUND_WEBHOOK_SECRET: 'short' }, 'worker'),
      ).toMatchObject({ enabled: true })
    })

    it('still fails fast on the variables the worker uses', () => {
      expect(() =>
        loadInboundEmailConfig({ ...withoutSecret, INBOUND_EMAIL_DOMAIN: 'localhost' }, 'worker'),
      ).toThrow(/INBOUND_EMAIL_DOMAIN/)
      expect(() =>
        loadInboundEmailConfig({ ...withoutSecret, INBOUND_MAX_BODY_BYTES: '0' }, 'worker'),
      ).toThrow(/INBOUND_MAX_BODY_BYTES/)
    })

    it('keeps requiring the secret for the API', () => {
      expect(() => loadInboundEmailConfig(withoutSecret, 'api')).toThrow(/INBOUND_WEBHOOK_SECRET/)
    })
  })
})
