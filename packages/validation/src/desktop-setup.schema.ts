import { z } from 'zod';
import { registerSchema } from './auth.schema';

export const setupAccountPresetSchema = z.enum([
  'TAXPAYER_SINGLE',
  'TAXPAYER_JOINT',
  'ADMIN_AND_TAXPAYER',
  'ADMIN_PLUS_SEPARATE_TAXPAYER',
]);

export type SetupAccountPreset = z.infer<typeof setupAccountPresetSchema>;

const setupPersonSchema = z.object({
  firstName: z.string().trim().min(1, 'First name is required').max(50),
  lastName: z.string().trim().min(1, 'Last name is required').max(50),
  email: registerSchema.shape.email,
  password: registerSchema.shape.password,
});

export const setupPrimaryUserSchema = setupPersonSchema.extend({
  isAdmin: z.boolean().default(false),
});

export const setupSecondaryUserSchema = setupPersonSchema.extend({
  role: z.enum(['CO_FILER', 'PRIMARY_FILER']).default('CO_FILER'),
});

export const setupHouseholdSchema = z.object({
  name: z.string().trim().min(1, 'Household name is required').max(100),
  taxYear: z.union([z.literal(2025), z.literal(2026)]).default(2025),
  taxClass: z.enum(['CLASS_1', 'CLASS_1A', 'CLASS_2']).default('CLASS_1'),
  taxResidence: z.enum(['RESIDENT', 'NON_RESIDENT']).default('RESIDENT'),
});

export const setupLmStudioSeedSchema = z.object({
  enabled: z.boolean().default(false),
  endpointUrl: z
    .string()
    .trim()
    .url()
    .refine(
      (value) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(value),
      'LM Studio endpoint must point to localhost or 127.0.0.1',
    ),
  visionModelId: z.string().trim().min(1).max(200),
  visionDisplayName: z.string().trim().min(1).max(200),
  textModelId: z.string().trim().min(1).max(200).optional(),
  textDisplayName: z.string().trim().min(1).max(200).optional(),
  timeoutMs: z.number().int().min(5_000).max(300_000).default(90_000),
});

export const bootstrapSeedSchema = z
  .object({
    preset: setupAccountPresetSchema,
    primaryUser: setupPrimaryUserSchema,
    secondaryUser: setupSecondaryUserSchema.optional(),
    household: setupHouseholdSchema,
    includeDemoData: z.boolean().default(false),
    lmStudio: setupLmStudioSeedSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const needsSecondary =
      data.preset === 'TAXPAYER_JOINT' || data.preset === 'ADMIN_PLUS_SEPARATE_TAXPAYER';
    if (needsSecondary && !data.secondaryUser) {
      ctx.addIssue({
        code: 'custom',
        path: ['secondaryUser'],
        message: 'A second account is required for this account preset',
      });
    }
    if (
      data.secondaryUser &&
      data.secondaryUser.email.toLowerCase() === data.primaryUser.email.toLowerCase()
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['secondaryUser', 'email'],
        message: 'Primary and secondary accounts must use different email addresses',
      });
    }
  });

export type BootstrapSeedPayload = z.infer<typeof bootstrapSeedSchema>;
