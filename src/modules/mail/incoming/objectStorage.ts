import {
  GetObjectCommand,
  type GetObjectCommandOutput,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3'
import { createStorageClient, loadStorageConfig } from '../attachments/objectStorage.js'
import { type InboundObjectStorage, InboundPermanentError } from './types.js'

const metadataKeys = ['envelope-from', 'envelope-to', 'received-at'] as const

/**
 * Inbound raw messages live in the environment's private bucket under `inbound/`, written by
 * the Cloudflare Email Worker. Custom metadata values are URI-encoded by the Worker.
 */
export function createInboundObjectStorage(
  environment: Record<string, string | undefined>,
): InboundObjectStorage {
  const config = loadStorageConfig(environment)
  const client = createStorageClient(config)
  return {
    async readRaw(key, maxBytes) {
      let result: GetObjectCommandOutput
      try {
        result = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
      } catch (error) {
        if (error instanceof Error && error.name === 'NoSuchKey') return null
        throw error
      }
      const body = result.Body as (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined
      if (!body) throw new Error('Inbound object has no body')
      if ((result.ContentLength ?? 0) > maxBytes) {
        body.destroy?.()
        throw new InboundPermanentError('raw_too_large')
      }
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of body) {
        size += chunk.byteLength
        if (size > maxBytes) {
          body.destroy?.()
          throw new InboundPermanentError('raw_too_large')
        }
        chunks.push(chunk)
      }
      const metadata: Partial<Record<(typeof metadataKeys)[number], string>> = {}
      for (const name of metadataKeys) {
        const value = result.Metadata?.[name]
        if (value === undefined) continue
        try {
          metadata[name] = decodeURIComponent(value)
        } catch {
          // Malformed metadata is ignored; the queue row or parsed headers take precedence.
        }
      }
      return { bytes: Buffer.concat(chunks), size, metadata }
    },
    async listRawKeys(prefix, cursor) {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix,
          MaxKeys: 1000,
          ContinuationToken: cursor,
        }),
      )
      return {
        keys: (page.Contents ?? []).flatMap((item) => (item.Key ? [item.Key] : [])),
        nextCursor: page.NextContinuationToken,
      }
    },
    async putAttachment(key, bytes, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: bytes,
          ContentType: contentType,
          ContentLength: bytes.byteLength,
        }),
      )
    },
  }
}
