import { type Env, handleEmail } from './handler'

export default {
  async email(message, env) {
    await handleEmail(message, env, {
      fetch: (request) => fetch(request),
      now: () => Date.now(),
      uuid: () => crypto.randomUUID(),
      // Structured Workers Logs entries: object keys and outcomes, never addresses or content.
      log: (level, event, fields) => console[level](JSON.stringify({ event, ...fields })),
    })
  },
} satisfies ExportedHandler<Env>
