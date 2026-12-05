import { fetchResourceRoutes } from '@/lib/bank-browser/routes'

const routes = fetchResourceRoutes('northmill')
export const GET = routes.GET
export const POST = routes.POST
