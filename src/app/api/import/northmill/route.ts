import { fetchBankStartRoutes } from '@/lib/bank-browser/routes'

// Northmill: the chosen account (or the only one), or { discover: true } to add one picked at the bank.
const routes = fetchBankStartRoutes('northmill')
export const GET = routes.GET
export const POST = routes.POST
