import type { Role } from '../lib/roles.js';

// Adds our own fields to Express's Request type.
declare global {
  namespace Express {
    interface Request {
      /** Set by requireAuth. */
      user?: { id: string };
      /** Set by requireWorkspaceRole. */
      membership?: { workspaceId: string; role: Role };
    }
  }
}

export {};
