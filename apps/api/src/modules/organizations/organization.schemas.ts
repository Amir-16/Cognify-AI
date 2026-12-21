import { z } from 'zod';

export const organizationNameSchema = z.string().trim().min(2).max(100);

export const createOrganizationSchema = z.strictObject({ name: organizationNameSchema });
export type CreateOrganizationBody = z.infer<typeof createOrganizationSchema>;
