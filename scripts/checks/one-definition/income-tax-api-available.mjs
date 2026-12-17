export default {
  rule: 'income-tax-api-available',
  says: "An INK2 or INK3 goes to Skatteverket through the Inkomstdeklaration 2-4 API only where the Skatteverket integration is on, SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL names the API's base URL, the company is switched on for it (company_features key income_tax_filing; every company on a self-hosted installation), and the company's calls do not go through the connector.",
  home: 'src/lib/skatteverket/income-tax-api.ts: incomeTaxApiAvailable',
  why: 'The send path stays hidden until all of it holds: a door that read the variable itself could show the step where the routes refuse it, or call the API through a connector that does not carry it.',
  match: [/process\.env(\.|\[['"`])SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL/],
  sanctioned: ['lib/skatteverket/income-tax-api.ts'],
}
