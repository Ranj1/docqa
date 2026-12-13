import type { Role } from '../api/types';

/**
 * The same rules as the API (api/src/lib/roles.ts), used only to decide what
 * to SHOW. The API still checks every request: hiding a button is not security.
 */
const RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3, owner: 4 };

export function hasAtLeast(role: Role, minimum: Role): boolean {
  return RANK[role] >= RANK[minimum];
}

/** You can only give, change or remove a role that is lower than your own. */
export function canManage(actorRole: Role, targetRole: Role): boolean {
  return RANK[actorRole] > RANK[targetRole];
}

/** Roles you can give someone. "owner" can't be given: there is one owner. */
export const ASSIGNABLE_ROLES: Role[] = ['admin', 'member', 'viewer'];

export const ROLE_INFO: Record<Role, { label: string; short: string }> = {
  owner: { label: 'Owner', short: 'everything' },
  admin: { label: 'Admin', short: 'also manages people' },
  member: { label: 'Member', short: 'asks and adds documents' },
  viewer: { label: 'Viewer', short: 'only asks questions' },
};

/** Highest role first, then by name. */
export function byRole<T extends { role: Role; name: string }>(a: T, b: T): number {
  return RANK[b.role] - RANK[a.role] || a.name.localeCompare(b.name);
}
