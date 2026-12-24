export interface IAirtableShareLink {
  shareId: string;
  /** Absent from the short forms: a bare `shr…` id and `airtable.com/shr…`. */
  baseId?: string;
}

/**
 * Reads the ids out of an Airtable shared-base link. The import forms and the
 * server both use it, so a link the form accepts is one the server can request.
 *
 * Only whole path segments count: an id in the query or the hash, or the letters
 * "shr" inside another id, do not make a link a shared one. Whether the link is
 * public, and shares a whole base, is only known once it is requested.
 */
export const parseAirtableShareLink = (link: string): IAirtableShareLink | undefined => {
  const segments = link.trim().split(/[?#]/, 1)[0].split('/');
  const shareId = segments.find((segment) => /^shr[A-Za-z0-9]+$/.test(segment));
  if (!shareId) return undefined;
  const baseId = segments.find((segment) => /^app[A-Za-z0-9]+$/.test(segment));
  return baseId ? { shareId, baseId } : { shareId };
};
