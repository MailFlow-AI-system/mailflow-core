import { defineConfig } from 'vitest/config'

// Unit tests run in Node with mocked bindings; they never reach Cloudflare.
export default defineConfig({ test: { environment: 'node', include: ['test/**/*.test.ts'] } })
