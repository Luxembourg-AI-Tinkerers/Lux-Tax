import { z } from 'zod';
import {
  setupAccountPresetSchema,
  setupHouseholdSchema,
  setupPrimaryUserSchema,
  setupSecondaryUserSchema,
} from '@luxtax/validation';
import { validateModelSlug } from './lmstudio-manager';

export const wizardLmStudioRequestSchema = z
  .object({
    enabled: z.boolean().default(false),
    profile: z
      .enum(['compact-multimodal', 'high-accuracy-pair', 'custom'])
      .default('compact-multimodal'),
    customVisionSlug: z.string().trim().optional(),
    customTextSlug: z.string().trim().optional(),
    port: z.number().int().min(1024).max(65535).default(1234),
    autoStart: z.boolean().default(true),
    continueOnError: z.boolean().default(false),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && cfg.profile === 'custom') {
      try {
        validateModelSlug(cfg.customVisionSlug ?? '');
      } catch (e) {
        ctx.addIssue({
          code: 'custom',
          path: ['customVisionSlug'],
          message: e instanceof Error ? e.message : 'Invalid custom vision model slug',
        });
      }
      if (cfg.customTextSlug?.trim()) {
        try {
          validateModelSlug(cfg.customTextSlug);
        } catch (e) {
          ctx.addIssue({
            code: 'custom',
            path: ['customTextSlug'],
            message: e instanceof Error ? e.message : 'Invalid custom text model slug',
          });
        }
      }
    }
  });

/**
 * Validates the pre-provisioning payload submitted by the Desktop Setup Wizard.
 *
 * Intentionally does NOT intersect `bootstrapSeedSchema` (whose optional `lmStudio`
 * field expects the post-provisioning seed shape with resolved `endpointUrl` and
 * model identifiers created during Step 4).
 */
export const wizardSubmissionSchema = z
  .object({
    preset: setupAccountPresetSchema,
    primaryUser: setupPrimaryUserSchema,
    secondaryUser: setupSecondaryUserSchema.optional(),
    household: setupHouseholdSchema,
    includeDemoData: z.boolean().default(false),
    enableOcr: z.boolean().default(true),
    enableLanAccess: z.boolean().default(true),
    lmStudio: wizardLmStudioRequestSchema.default({
      enabled: false,
      profile: 'compact-multimodal',
      port: 1234,
      autoStart: true,
      continueOnError: false,
    }),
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

export const wizardUpdateSchema = z.object({
  enableOcr: z.boolean().default(true),
  enableLanAccess: z.boolean().default(true),
  lmStudio: wizardLmStudioRequestSchema.default({
    enabled: false,
    profile: 'compact-multimodal',
    port: 1234,
    autoStart: true,
    continueOnError: false,
  }),
});

export type WizardSubmissionInput = z.infer<typeof wizardSubmissionSchema>;
export type WizardUpdateInput = z.infer<typeof wizardUpdateSchema>;
