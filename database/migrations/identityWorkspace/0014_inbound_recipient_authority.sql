-- Maps an inbound address local part (the workspace slug) to its workspace and owner for the
-- machine-to-machine inbound email flow, which has no signed-in user. It returns only those two
-- identifiers, for an exact DNS-safe slug, and never lists or searches workspaces.
CREATE FUNCTION identity_workspace.resolve_inbound_recipient(target_slug text)
RETURNS TABLE(workspace_id text, owner_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
SET row_security = off
AS $$
  SELECT o.id, m.user_id
  FROM identity_workspace.organization o
  JOIN identity_workspace.member m ON m.organization_id = o.id AND m.role = 'owner'
  WHERE target_slug IS NOT NULL
    AND length(target_slug) <= 63
    AND target_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    AND o.slug = target_slug
  -- workspace_one_owner already allows one owner; the order keeps LIMIT 1 deterministic anyway.
  ORDER BY m.created_at, m.user_id
  LIMIT 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION identity_workspace.resolve_inbound_recipient(text) FROM PUBLIC;
-- Deployment gate: grant EXECUTE only to the reviewed restricted runtime role.
