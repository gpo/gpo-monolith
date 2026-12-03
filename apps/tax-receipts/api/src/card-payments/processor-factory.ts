import type { Env } from '../env.js';
import { FakeCardProcessor } from './fake-processor.js';
import type { CardProcessor } from './processor.js';
import { StripeCardProcessor } from './stripe-processor.js';

/** The card processor the environment asks for, or null when card payments
 *  are off. env.ts has already checked the keys. */
export function buildCardProcessor(env: Env): CardProcessor | null {
  switch (env.CARD_PROCESSOR) {
    case 'off':
      return null;
    case 'fake':
      return new FakeCardProcessor();
    case 'stripe':
      return new StripeCardProcessor({
        secretKey: env.STRIPE_SECRET_KEY!,
        publishableKey: env.STRIPE_PUBLISHABLE_KEY!,
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
      });
  }
}
