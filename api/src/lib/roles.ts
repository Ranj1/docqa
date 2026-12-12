export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** Higher number = more power. */
const RANK: Record<Role, number> = {
  viewer: 1,
  member: 2,
  admin: 3,
  owner: 4,
};

export function rankOf(role: Role): number {
  return RANK[role];
}

/** Does `role` have at least the power of `minimum`? */
export function hasAtLeast(role: Role, minimum: Role): boolean {
  return RANK[role] >= RANK[minimum];
}

/**
 * The one rule for managing members:
 * you can only give, change or remove a role that is LOWER than your own.
 * So an owner can manage admins, members and viewers;
 * an admin can manage members and viewers; nobody can create a second owner here.
 */
export function canManage(actorRole: Role, targetRole: Role): boolean {
  return RANK[actorRole] > RANK[targetRole];
}
