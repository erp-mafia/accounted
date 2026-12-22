import { fetchResourceRoutes } from '@/lib/bank-browser/routes'

const routes = fetchResourceRoutes('hallon')
export const GET = routes.GET
export const POST = routes.POST
