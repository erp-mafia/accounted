export default {
  rule: 'acting-actor',
  says: "The record of a decision (a warning answered with force, a period unlocked) names who made it: the person, or the credential that acted for them, as the verifikat's own commit columns do.",
  home: 'src/lib/bookkeeping/acting-actor.ts: actingAuditActor, actingHistoryActor',
  why: "Shared booking code knows only the user id, so each record written there named the person, also when their agent or key had approved.",
  match: [
    /actor: \{ type: 'user', id: (?:\w+\.)?(?:userId|user\.id) \}/,
    /user_id: (?:\w+\.)?(?:userId|user\.id), actor_type: 'user'/,
  ],
  sanctioned: ['lib/bookkeeping/acting-actor.ts'],
  allowed: {
    'app/api/settings/oauth-clients/[id]/route.ts': 'a cookie-session route: only a person reaches it',
    'app/api/transactions/[id]/book/route.ts': 'a cookie-session route: only a person reaches it',
    'app/api/invoices/[id]/mark-paid/route.ts': 'a cookie-session route: only a person reaches it',
    'app/api/supplier-invoices/[id]/mark-paid/route.ts': 'a cookie-session route: only a person reaches it',
    'extensions/general/invoice-inbox/index.ts': 'a page button behind the cookie session: only a person reaches it',
    'lib/operations/inbox-sort.ts': 'Lägg i Inkommande, a button behind the cookie session: only a person reaches it',
    'lib/pending-operations/record-app-approval.ts': "a person's own approval in the app",
  },
}
