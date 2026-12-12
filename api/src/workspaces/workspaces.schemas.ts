import { z } from 'zod';
import { emailSchema } from '../auth/auth.schemas.js';

// "owner" is left out on purpose: you can't make a second owner through
// these endpoints. Transferring ownership is a separate feature (later).
export const assignableRoleSchema = z.enum(['admin', 'member', 'viewer']);

export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1, 'Name is required.').max(100),
});

export const addMemberSchema = z.object({
  email: emailSchema,
  role: assignableRoleSchema.default('member'),
});

export const changeRoleSchema = z.object({
  role: assignableRoleSchema,
});

export const userIdParamSchema = z.uuid();
