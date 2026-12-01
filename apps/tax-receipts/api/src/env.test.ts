import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgresql://gpo:gpo@localhost:5432/db',
  SESSION_SECRET: 'x'.repeat(32),
};

describe('loadEnv', () => {
  it('lists every missing required variable in one error', () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL[\s\S]*SESSION_SECRET/);
  });

  it('applies development defaults', () => {
    const env = loadEnv(base);
    expect(env.PUBLIC_WEB_URL).toBe('http://localhost:5173');
    expect(env.EMAIL_FROM).toBe('GPO Tax Receipts <receipts@localhost>');
  });

  it('requires PUBLIC_WEB_URL in production', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(/PUBLIC_WEB_URL: required when NODE_ENV=production/);
    expect(loadEnv({ ...base, NODE_ENV: 'production', PUBLIC_WEB_URL: 'https://example.org' }).PUBLIC_WEB_URL).toBe('https://example.org');
  });

  it('requires RESEND_API_KEY and EMAIL_FROM for the resend provider', () => {
    expect(() => loadEnv({ ...base, EMAIL_PROVIDER: 'resend', EMAIL_FROM: '' })).toThrow(/RESEND_API_KEY[\s\S]*EMAIL_FROM/);
  });

  it('card payments default to the fake processor, and off in production', () => {
    expect(loadEnv(base).CARD_PROCESSOR).toBe('fake');
    expect(loadEnv({ ...base, NODE_ENV: 'production', PUBLIC_WEB_URL: 'https://example.org' }).CARD_PROCESSOR).toBe('off');
  });

  it('requires the three Stripe keys for the stripe processor', () => {
    expect(() => loadEnv({ ...base, CARD_PROCESSOR: 'stripe' })).toThrow(
      /STRIPE_SECRET_KEY[\s\S]*STRIPE_PUBLISHABLE_KEY[\s\S]*STRIPE_WEBHOOK_SECRET/,
    );
  });

  it('refuses live Stripe keys unless STRIPE_LIVE_ALLOWED is true', () => {
    const live = {
      ...base,
      CARD_PROCESSOR: 'stripe',
      STRIPE_SECRET_KEY: 'sk_live_x',
      STRIPE_PUBLISHABLE_KEY: 'pk_live_x',
      STRIPE_WEBHOOK_SECRET: 'whsec_x',
    };
    expect(() => loadEnv(live)).toThrow(/STRIPE_LIVE_ALLOWED=true/);
    expect(loadEnv({ ...live, STRIPE_LIVE_ALLOWED: 'true' }).CARD_PROCESSOR).toBe('stripe');
    expect(loadEnv({ ...live, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_PUBLISHABLE_KEY: 'pk_test_x' }).CARD_PROCESSOR).toBe('stripe');
  });
});
