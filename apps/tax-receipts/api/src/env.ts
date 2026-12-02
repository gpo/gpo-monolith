import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  SESSION_SECRET: z
    .string()
    .min(32, 'SESSION_SECRET must be at least 32 characters'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  /** trust the X-Forwarded-* headers (behind the GCP load balancer). */
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** where Artifact bytes (receipt PDFs, etc.) are written. A local-disk
   *  stand-in (ticket 3.1) — object storage is a later infra ticket; the
   *  Artifact.uri pointer stays storage-agnostic so that swap needs no
   *  schema change. */
  ARTIFACT_STORAGE_DIR: z.string().default('./storage/artifacts'),
  /** which email adapter sends (ticket 3.6): `dev` sends nothing and keeps
   *  the outbox rows as the record; `resend` needs RESEND_API_KEY and an
   *  EMAIL_FROM on a domain verified in Resend. */
  EMAIL_PROVIDER: z.enum(['dev', 'resend']).default('dev'),
  /** the hard stop on real email: only when this is `true` can an admin turn
   *  live sending on (Admin > Emails). Set it in production only; everywhere
   *  else sends are simulated end to end. */
  EMAIL_LIVE_SENDING_ALLOWED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  RESEND_API_KEY: z.string().optional(),
  /** `whsec_...` from the Resend webhook settings; without it the webhook
   *  route refuses every request */
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  /** required when EMAIL_PROVIDER=resend; the default only suits `dev` */
  EMAIL_FROM: z.string().optional(),
  EMAIL_REPLY_TO: z.string().optional(),
  /** sends per second; Resend's default team limit is 10 */
  EMAIL_RATE_PER_SECOND: z.coerce.number().positive().default(5),
  /** cap on sends in any rolling 24 hours, for warming up a new sending
   *  domain; unset means no cap */
  EMAIL_DAILY_LIMIT: z.coerce.number().int().positive().optional(),
  EMAIL_DISPATCH_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  /** the web app's public origin, for links in donor email; required in
   *  production so donor links never point at localhost */
  PUBLIC_WEB_URL: z.string().url().optional(),
  /** who takes card payments (virtual terminal, #183): `off` hides them,
   *  `fake` is the in-memory stand-in that charges nothing, `stripe` needs
   *  the three STRIPE_ keys. Defaults to `fake`, or `off` in production. */
  CARD_PROCESSOR: z.enum(['off', 'fake', 'stripe']).optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  /** `whsec_...` from the Stripe webhook endpoint; without it the webhook
   *  route refuses every request */
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  /** the hard stop on real charges: a live key (`sk_live_`) is refused
   *  unless this is `true`. Set it in production only, so the demo space
   *  and staging can only ever hold Stripe test-mode keys. */
  STRIPE_LIVE_ALLOWED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
}).superRefine((env, ctx) => {
  if (env.EMAIL_PROVIDER === 'resend') {
    if (!env.RESEND_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['RESEND_API_KEY'], message: 'required when EMAIL_PROVIDER=resend' });
    }
    if (!env.EMAIL_FROM) {
      ctx.addIssue({ code: 'custom', path: ['EMAIL_FROM'], message: 'required when EMAIL_PROVIDER=resend' });
    }
  }
  if (env.CARD_PROCESSOR === 'stripe') {
    for (const key of ['STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY', 'STRIPE_WEBHOOK_SECRET'] as const) {
      if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'required when CARD_PROCESSOR=stripe' });
    }
    const live = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? '') || /^pk_live_/.test(env.STRIPE_PUBLISHABLE_KEY ?? '');
    if (live && !env.STRIPE_LIVE_ALLOWED) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_SECRET_KEY'],
        message: 'a live Stripe key needs STRIPE_LIVE_ALLOWED=true (use test-mode keys everywhere but production)',
      });
    }
  }
  if (env.NODE_ENV === 'production' && !env.PUBLIC_WEB_URL) {
    ctx.addIssue({ code: 'custom', path: ['PUBLIC_WEB_URL'], message: 'required when NODE_ENV=production' });
  }
}).transform((env) => ({
  ...env,
  EMAIL_FROM: env.EMAIL_FROM || 'GPO Tax Receipts <receipts@localhost>',
  PUBLIC_WEB_URL: env.PUBLIC_WEB_URL ?? 'http://localhost:5173',
  CARD_PROCESSOR: env.CARD_PROCESSOR ?? (env.NODE_ENV === 'production' ? 'off' : 'fake'),
}));

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment:\n${issues}`);
  }
  return parsed.data;
}
