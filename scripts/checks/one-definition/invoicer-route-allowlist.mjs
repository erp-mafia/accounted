export default {
  rule: 'invoicer-route-allowlist',
  says: 'The invoicing role (Fakturering) does on every door only what its dashboard routes give it: a v1 operation inside its scopes whose dashboard route is outside that list is refused, with one answer.',
  home: 'src/lib/auth/invoicer-role.ts: INVOICER_ROUTES, asked through roleReachesRoute, roleAllowsApiOperation, roleAllowsApiInput, roleAllowsMcpTool and roleReadsMcpResources (the answer: INVOICER_ROUTE_REFUSAL; on v1 v1InvoicerRouteRefusal)',
  why: 'The v1 gate held the role to its scopes only, so an invoicer key registered a payment, booked and changed underlag, which the dashboard refuses the role.',
  match: [
    // the refusal's code or its messages written by hand
    /['"`]INVOICER_ROUTE_NOT_ALLOWED['"`]/,
    /Rollen Fakturering når bara/,
    /Invoicing role reaches only/,
    // a v1 handler asking for the role itself instead of the gate
    /\bisInvoicerRole\(\s*ctx\.companyRole\b/,
    /\bctx\.companyRole\s*===?\s*(?:['"`]invoicer['"`]|INVOICER_ROLE\b)/,
  ],
  sanctioned: ['lib/auth/invoicer-role.ts'],
}
