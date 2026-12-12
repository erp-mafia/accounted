import { fetchBankStartRoutes } from '@/lib/bank-browser/routes'

const routes = fetchBankStartRoutes('northmill')
export const GET = routes.GET
export const POST = routes.POST
