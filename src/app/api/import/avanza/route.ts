import { fetchBankStartRoutes } from '@/lib/bank-browser/routes'

// Avanza: one depå per fetch, by its number; incremental from the day before its newest row.
const routes = fetchBankStartRoutes('avanza')
export const GET = routes.GET
export const POST = routes.POST
