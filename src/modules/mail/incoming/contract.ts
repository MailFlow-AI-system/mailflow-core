import { z } from 'zod'
import { inboundObjectKeyPattern } from './inboundIds.js'
import { MAX_INBOUND_RAW_BYTES } from './runtimeConfig.js'

const text = (maximum: number) =>
  z
    .string()
    .max(maximum)
    .refine((value) => !value.includes('\0'))

export const addressCheckRequestSchema = z.strictObject({ recipient: text(320) })

export const inboundNotificationSchema = z.strictObject({
  objectKey: z.string().max(200).regex(inboundObjectKeyPattern),
  // Empty for a null reverse path (`MAIL FROM:<>`), as used by bounces.
  envelopeFrom: text(998),
  envelopeTo: text(320).pipe(z.string().min(3)),
  receivedAt: z.iso.datetime({ offset: true }),
  size: z.number().int().min(0).max(MAX_INBOUND_RAW_BYTES),
})

export type AddressCheckResponse = { accept: boolean }
