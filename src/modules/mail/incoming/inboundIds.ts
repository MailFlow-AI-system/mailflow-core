import { createHash } from 'node:crypto'

const namespace = Buffer.from('2f1c6a4e8b7d4c19a3e05f6d7b8c9a01', 'hex')

/**
 * Name-based UUID (version 5 layout) for rows and objects derived from one raw R2 object.
 * Retrying the same object always targets the same message, attachment ids and object keys,
 * so a retry after a partial failure overwrites instead of duplicating.
 */
export function inboundUuid(...parts: (string | number)[]) {
  const bytes = createHash('sha1')
    .update(namespace)
    .update(JSON.stringify(parts))
    .digest()
    .subarray(0, 16)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const inboundObjectKeyPattern =
  /^inbound\/[0-9]{4}\/[0-9]{2}\/[0-9]{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.eml$/
