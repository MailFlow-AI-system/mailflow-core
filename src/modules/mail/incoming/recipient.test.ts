import { describe, expect, it } from 'vitest'
import { parseInboundRecipient } from './recipient.js'

const domain = 'inbox.mailflow-ai.online'

describe('inbound recipient parsing', () => {
  it.each([
    ['acme@inbox.mailflow-ai.online', 'acme'],
    ['ACME@Inbox.MailFlow-AI.online', 'acme'],
    ['  acme-team@inbox.mailflow-ai.online ', 'acme-team'],
    ['acme+billing@inbox.mailflow-ai.online', 'acme'],
    ['a1@inbox.mailflow-ai.online', 'a1'],
  ])('maps %s to the workspace local part %s', (address, expected) => {
    expect(parseInboundRecipient(address, domain)).toBe(expected)
  })

  it.each([
    'acme@mailflow-ai.online',
    'acme@inbox-dev.mailflow-ai.online',
    'acme@evil.inbox.mailflow-ai.online',
    'acme@inbox.mailflow-ai.online.evil.test',
    'acme',
    '@inbox.mailflow-ai.online',
    '+tag@inbox.mailflow-ai.online',
    'acme@@inbox.mailflow-ai.online',
    'ac@me@inbox.mailflow-ai.online',
    '-acme@inbox.mailflow-ai.online',
    'acme-@inbox.mailflow-ai.online',
    'ac--me@inbox.mailflow-ai.online',
    'ac_me@inbox.mailflow-ai.online',
    'ac.me@inbox.mailflow-ai.online',
    '"acme"@inbox.mailflow-ai.online',
    'acme\u0000@inbox.mailflow-ai.online',
    'équipe@inbox.mailflow-ai.online',
    `${'a'.repeat(64)}@inbox.mailflow-ai.online`,
    `acme+${'x'.repeat(300)}@inbox.mailflow-ai.online`,
    '',
  ])('rejects %j', (address) => {
    expect(parseInboundRecipient(address, domain)).toBeNull()
  })
})
