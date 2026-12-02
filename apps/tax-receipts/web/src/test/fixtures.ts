import type { Me } from '../api.js';

export const ME: Me = {
  id: 'u1',
  name: 'Terry Tester',
  email: 'terry@example.org',
  role: 'sysadmin',
  roleName: 'System administrator',
  permissions: ['system.manage'],
  allRidings: true,
  ridingGrants: [],
  can: {
    issueReceipts: true,
    sendDonorPrechecks: true,
    administerKillSwitch: true,
    viewEntityReports: true,
    generateEntityReports: true,
    shareEntityReports: true,
    prepareRtdFilings: true,
    sendRtdFilings: true,
    fileEOForms: true,
    enterPayments: true,
    chargeCards: true,
    readStripeRecords: false,
    editContributions: true,
    addContacts: true,
    editContacts: true,
    correctContributions: true,
    correctReceipts: true,
    administerUsers: true,
    administerSettings: true,
    manageRecipientNames: true,
    manageSystem: true,
    readAllRecords: true,
  },
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
