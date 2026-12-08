/**
 * Vitest setup for the tests over the simulated company. The company must
 * already be built; a test against nothing would prove nothing.
 */
import { registerInitLoader } from '@/lib/initialized'
import { signServiceRoleJwt, TOOL_PG_REST_URL } from '@/tests/tool-pg/client'
import { installSimNetwork } from './network'

registerInitLoader(() => import('@/lib/init').then((m) => m.ensureInitialized()))
// The company pays one month in two runs (generate.ts, earlyPay): the reports
// read it as a company with several runs in one month.
process.env.SALARY_EXTRA_RUNS_COMPANY_IDS = '*'
// A tool that opens its own service client (createServiceClient, as
// gnubok_get_signing_request does) reads these, as in the build: always this
// machine's database. Set here, before any test file loads lib/supabase/server,
// which reads them once when it is imported.
process.env.NEXT_PUBLIC_SUPABASE_URL = TOOL_PG_REST_URL
process.env.SUPABASE_SERVICE_ROLE_KEY = signServiceRoleJwt()
installSimNetwork({ databaseUrl: TOOL_PG_REST_URL, bareRest: true })
