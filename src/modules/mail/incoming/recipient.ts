const localPartPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Maps `{workspace-slug}[+tag]@{inbound domain}` to the workspace slug. Anything else,
 * including quoted or non-ASCII local parts and other domains, is not an inbound address.
 */
export function parseInboundRecipient(address: string, domain: string): string | null {
  const normalized = address.trim().toLowerCase()
  if (!normalized || normalized.length > 254) return null
  const separator = normalized.indexOf('@')
  if (separator <= 0 || separator !== normalized.lastIndexOf('@')) return null
  if (normalized.slice(separator + 1) !== domain.toLowerCase()) return null
  const localPart = normalized.slice(0, separator).split('+', 1)[0] ?? ''
  if (localPart.length > 63 || !localPartPattern.test(localPart)) return null
  return localPart
}
