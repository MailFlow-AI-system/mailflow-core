import type { DatabaseRoleResult, WorkspacePool } from './types.js'

export type InboundRecipientResolution = { workspaceId: string; ownerId: string }

/**
 * Resolves an inbound address local part through the privileged SQL function, which exposes
 * only the workspace id and owner id for an exact slug. Inbound email has no signed-in user.
 */
export function createInboundRecipientResolver(pool: WorkspacePool) {
  return async (slug: string): Promise<InboundRecipientResolution | null> => {
    const client = await pool.connect()
    try {
      const result = await client.query<{ workspace_id: string; owner_id: string }>(
        'select workspace_id, owner_id from identity_workspace.resolve_inbound_recipient($1)',
        [slug],
      )
      const row = result.rows[0]
      return row ? { workspaceId: row.workspace_id, ownerId: row.owner_id } : null
    } finally {
      client.release()
    }
  }
}

export async function assertInboundRecipientDatabaseRole(pool: WorkspacePool) {
  const client = await pool.connect()
  try {
    const result = await client.query<DatabaseRoleResult>(`select not exists (
        select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        join pg_roles r on r.oid=p.proowner
        where n.nspname='identity_workspace' and p.proname='resolve_inbound_recipient'
        and pg_get_function_identity_arguments(p.oid)='target_slug text' and p.prosecdef
        and (r.rolsuper or r.rolbypassrls) and not pg_has_role(current_user,p.proowner,'MEMBER')
        and has_function_privilege(current_user,p.oid,'EXECUTE')
      ) as unsafe`)
    if (!result.rows[0] || result.rows[0].unsafe)
      throw new Error(
        'Inbound email requires an explicitly granted privileged recipient function and a non-owner role',
      )
  } finally {
    client.release()
  }
}
