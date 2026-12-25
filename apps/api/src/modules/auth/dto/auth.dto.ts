import { z } from 'zod';
import { organizationNameSchema } from '../../organizations/organization.schemas';

/** Trimmed and lower-cased: the DB stores emails lower-case (CHECK constraint). */
export const emailSchema = z
  .string()
  .trim()
  .max(254)
  .pipe(z.email())
  .transform((email) => email.toLowerCase());

/**
 * NIST SP 800-63B: length over composition rules. 12+ characters, no forced
 * symbols. The 128 cap stops multi-megabyte "passwords" from tying up Argon2.
 */
export const passwordSchema = z.string().min(12).max(128);

export const signupSchema = z.strictObject({
  email: emailSchema,
  password: passwordSchema,
  fullName: z.string().trim().min(1).max(100),
  organizationName: organizationNameSchema.optional(),
});
export type SignupBody = z.infer<typeof signupSchema>;

export const loginSchema = z.strictObject({
  email: emailSchema,
  // No length rules on login: they'd tell an attacker about the policy.
  password: z.string().min(1).max(128),
});
export type LoginBody = z.infer<typeof loginSchema>;

export const switchOrganizationSchema = z.strictObject({ organizationId: z.uuid() });
export type SwitchOrganizationBody = z.infer<typeof switchOrganizationSchema>;
