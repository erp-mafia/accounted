/** Vitest setup for the K3 case's judge: the simulated company's, with K3 switched on for the built company alone. */
import '../setup'
import fs from 'node:fs'
import { K3_STATE_FILE } from './paths'

if (!fs.existsSync(K3_STATE_FILE)) {
  throw new Error(`no K3 company: run npm run sim:build -- --k3 (${K3_STATE_FILE} is missing)`)
}
// The register of avtal och säkerheter, as the build had it on (scripts/sim/build.ts).
process.env.BOLAGET_COMPANY_IDS = '*'
process.env.K3_ARSREDOVISNING_COMPANY_IDS = JSON.parse(fs.readFileSync(K3_STATE_FILE, 'utf8')).companyId
