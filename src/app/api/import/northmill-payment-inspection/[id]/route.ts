import { fetchSessionRoutes } from '@/lib/bank-browser/routes'

const routes = fetchSessionRoutes('northmill-payment-inspection')
export const GET = routes.GET
export const DELETE = routes.DELETE
