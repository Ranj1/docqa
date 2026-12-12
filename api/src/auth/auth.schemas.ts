import { z } from 'zod';

// Trim and lower-case first, then check the format.
export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('Enter a valid email address.'));

export const signupSchema = z.object({
  email: emailSchema,
  name: z.string().trim().min(1, 'Name is required.').max(100),
  // A maximum matters too: hashing a 1 MB "password" would waste CPU (a cheap DoS).
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required.').max(128),
});
