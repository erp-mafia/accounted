import { EmployeeAbsenceClient } from './employee-absence-client'

/**
 * /anstalld: an employee's own page for reporting absence. The employee is
 * never a company member (lib/salary/employee-logins.ts): the page reads
 * only /api/account/employments, which answers with the signed-in person's
 * own links and reports. The middleware lets it through with no company and
 * sends a company-less employee here instead of to onboarding.
 */
export const dynamic = 'force-dynamic'

export default function EmployeeAbsencePage() {
  return <EmployeeAbsenceClient />
}
