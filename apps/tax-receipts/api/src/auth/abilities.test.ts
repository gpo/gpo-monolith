import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { describe, expect, it } from 'vitest';
import { defineAbilitiesFor, type AppAbility, type AppAction, type AppSubject } from './abilities.js';
import { BUILT_IN_ROLES, LOCKED_ROLE_KEYS, PERMISSION_KEYS } from './permissions.js';
import { roleKeyFromName } from './roles.js';

/**
 * The role switch `defineAbilitiesFor` used before roles became rows
 * (the `role_table` migration), kept verbatim apart from the shared
 * everyone-reads block and the designate block, which are unchanged in the
 * live code. BUILT_IN_ROLES must reproduce it so that no existing user
 * gains or loses access in the move.
 */
function legacyAbilities(role: string): AppAbility {
  const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
  switch (role) {
    case 'sysadmin':
      can('manage', 'all');
      break;
    case 'party_cfo':
      can('read', 'all');
      can('issue', 'Receipt');
      can('correct', 'Receipt');
      can('correct', 'Contribution');
      can('create', ['Payment', 'Contribution']);
      can('update', 'ContributionMetadata');
      can('file', ['RtdFiling', 'EOForm']);
      can(['create', 'share'], 'EntityReport');
      can('administer', 'IssuanceKillSwitch');
      break;
    case 'administrator':
      can('update', ['Contribution', 'ContributionMetadata']);
      can(['create', 'update'], 'WorkItem');
      can('correct', ['Receipt', 'Contribution']);
      can('create', ['Payment', 'Contribution']);
      break;
    case 'rules_authority':
      can('update', ['Contribution', 'ContributionMetadata']);
      can('update', 'WorkItem');
      can('correct', 'Contribution');
      break;
    case 'bookkeeper':
      can('read', 'all');
      can(['create', 'update', 'reconcile'], 'ReconciliationMark');
      can('create', 'EntityReport');
      can('update', 'WorkItem');
      break;
    case 'filer':
      can('read', 'all');
      can(['create', 'file'], ['RtdFiling', 'EOForm']);
      can(['create', 'share'], 'EntityReport');
      can('update', 'WorkItem');
      break;
    case 'process_owner':
      can('read', 'all');
      break;
    case 'organizer':
      can('share', 'EntityReport');
      break;
  }
  return build();
}

const ACTIONS: AppAction[] = [
  'manage', 'read', 'create', 'update', 'issue', 'correct', 'file', 'reconcile', 'share', 'administer', 'charge',
];
const SUBJECTS: AppSubject[] = [
  'all', 'Contribution', 'Contact', 'Payment', 'ContributionMetadata', 'Receipt', 'WorkItem', 'RtdFiling',
  'EntityReport', 'EOForm', 'ReconciliationMark', 'Period', 'ContributionLimit', 'User',
  'IssuanceKillSwitch', 'Riding', 'StripeRecord',
];

/**
 * Pairs the legacy switch never granted and no route checks, but which a
 * permission now grants alongside a pair that is checked:
 * `contribution.edit` grants update on both Contribution and
 * ContributionMetadata (as administrator and rules_authority had), so the
 * party CFO also gets the unchecked `update Contribution`.
 */
const ALLOWED_GAINS = new Set([
  'party_cfo:update:Contribution',
  // deliberate: `contact.manage` (D13) is a function the legacy switch
  // predates, given to the two roles that enter payments
  'party_cfo:create:Contact',
  'party_cfo:update:Contact',
  'administrator:create:Contact',
  'administrator:update:Contact',
  // deliberate: reading entity reports moved out of the everyone-reads
  // block into `entityReport.read` (EO row 66), given to the two roles that
  // are sent reports but held no read-all
  'organizer:read:EntityReport',
  'cfo:read:EntityReport',
  // deliberate: taking card payments (#183) is a function the legacy switch
  // predates, given to the two head office roles that enter payments and to
  // the new riding volunteer role
  'party_cfo:charge:Payment',
  'administrator:charge:Payment',
  'riding_volunteer:charge:Payment',
  // deliberate loss: raw Stripe records are outside "read all records"
  'party_cfo:read:StripeRecord',
  'bookkeeper:read:StripeRecord',
  'filer:read:StripeRecord',
  'process_owner:read:StripeRecord',
]);

const user = { id: 'u', isCfoDesignate: false, allRidings: true, ridingGrants: [] };

describe('built-in roles', () => {
  it.each(BUILT_IN_ROLES.map((r) => [r.key, r.permissions] as const))(
    '%s grants what the legacy role switch granted',
    (key, permissions) => {
      const now = defineAbilitiesFor({ ...user, permissions });
      // legacy abilities never included the shared reads; layer them on via
      // a permission-less user so the comparison covers only role rules
      const base = defineAbilitiesFor({ ...user, permissions: [] });
      const legacy = legacyAbilities(key);
      const diffs: string[] = [];
      for (const action of ACTIONS) {
        for (const subject of SUBJECTS) {
          const was = legacy.can(action, subject) || base.can(action, subject);
          const is = now.can(action, subject);
          if (was !== is && !ALLOWED_GAINS.has(`${key}:${action}:${subject}`)) {
            diffs.push(`${action} ${subject}: was ${was}, now ${is}`);
          }
        }
      }
      expect(diffs).toEqual([]);
    },
  );

  it('only reference catalogue permissions', () => {
    for (const role of BUILT_IN_ROLES) {
      for (const p of role.permissions) expect(PERMISSION_KEYS).toContain(p);
    }
  });

  it('lock the system administrator role, which holds full access', () => {
    expect(LOCKED_ROLE_KEYS.has('sysadmin')).toBe(true);
    expect(BUILT_IN_ROLES.find((r) => r.key === 'sysadmin')?.permissions).toEqual(['system.manage']);
  });
});

describe('card payments (#183)', () => {
  it('a riding volunteer can charge cards and do nothing else that changes data', () => {
    const role = BUILT_IN_ROLES.find((r) => r.key === 'riding_volunteer')!;
    const ability = defineAbilitiesFor({ ...user, allRidings: false, ridingGrants: [42], permissions: role.permissions });
    expect(ability.can('charge', 'Payment')).toBe(true);
    expect(ability.can('create', 'Payment')).toBe(false);
    expect(ability.can('create', 'Contact')).toBe(false);
    expect(ability.can('read', 'StripeRecord')).toBe(false);
  });

  it('charging a card is separate from recording a payment', () => {
    expect(defineAbilitiesFor({ ...user, permissions: ['payment.enter'] }).can('charge', 'Payment')).toBe(false);
    expect(defineAbilitiesFor({ ...user, permissions: ['payment.charge'] }).can('create', 'Payment')).toBe(false);
  });

  it('read all records does not reach raw Stripe records; their own permission or full access does', () => {
    expect(defineAbilitiesFor({ ...user, permissions: ['records.readAll'] }).can('read', 'StripeRecord')).toBe(false);
    expect(defineAbilitiesFor({ ...user, permissions: ['stripeRecords.read'] }).can('read', 'StripeRecord')).toBe(true);
    expect(defineAbilitiesFor({ ...user, permissions: ['system.manage'] }).can('read', 'StripeRecord')).toBe(true);
  });
});

describe('defineAbilitiesFor', () => {
  it('grants nothing for a permission key the catalogue does not have', () => {
    const ability = defineAbilitiesFor({ ...user, permissions: ['receipt.teleport'] });
    expect(ability.can('issue', 'Receipt')).toBe(false);
  });

  it('a custom role with users.administer can manage users but not settings', () => {
    const ability = defineAbilitiesFor({ ...user, permissions: ['users.administer'] });
    expect(ability.can('administer', 'User')).toBe(true);
    expect(ability.can('administer', 'Period')).toBe(false);
  });
});

describe('roleKeyFromName', () => {
  it('slugs a display name', () => {
    expect(roleKeyFromName('Riding Auditor')).toBe('riding_auditor');
    expect(roleKeyFromName('  Trésorier / CFO (East) ')).toBe('tresorier_cfo_east');
    expect(roleKeyFromName('!!!')).toBe('');
  });
});
