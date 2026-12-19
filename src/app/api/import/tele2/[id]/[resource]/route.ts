import { fetchResourceRoutes } from '@/lib/bank-browser/routes'

const routes = fetchResourceRoutes('tele2')
export const GET = routes.GET
export const POST = routes.POST
