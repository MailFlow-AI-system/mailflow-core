import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    conditions: ['development'],
  },
  test: {
    environment: 'node',
    // The Email Worker has its own toolchain and runs through `bun run check:inbound-worker`.
    exclude: [...configDefaults.exclude, 'workers/**'],
  },
})
