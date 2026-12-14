/**
 * The employee-login-proof guard catches a file that writes employee_logins
 * where it reaches it, hands an invite to an account (accepted_at and
 * user_id in one write) or answers the proof's refusals itself, and leaves a
 * door that asks acceptEmployeeLogin, a page that reads the refusal code it
 * was answered, a read of the table, and the neighbouring tables.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/employee-login-proof.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('employee-login-proof', () => {
  it.each([
    // A write that starts where the table is reached.
    "await service.from('employee_logins').update({ user_id: userId, accepted_at: now, token_hash: null }).eq('id', id)",
    '  await service.from("employee_logins").insert(row)',
    // The link written in one line, either column first.
    '    .update({ user_id: args.userId, accepted_at: nowIso, token_hash: null, token_expires_at: null })',
    '  await logins.update({ accepted_at: new Date().toISOString(), user_id: user.id })',
    '  await logins.upsert({ id, accepted_at: at, user_id: userId })',
    // The refusals answered somewhere else.
    "  if (user.email !== invite.email) return { ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' }",
    '  return { ok: false, code: "EMPLOYEE_LOGIN_WRONG_PERSON" }',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    // The home, asked.
    '  const result = await acceptEmployeeLogin(createServiceClient(), { token, userId, userEmail })',
    '  const proof = await proveEmployeeInvite(service, account, invite)',
    // A page reading the code it was answered, and the registry naming it.
    "        wrong: code === 'EMPLOYEE_LOGIN_WRONG_EMAIL' ? 'email' : code === 'EMPLOYEE_LOGIN_WRONG_PERSON' ? 'person' : null,",
    '  EMPLOYEE_LOGIN_WRONG_PERSON: {',
    // A read of the table: a count of live logins, a status for a card.
    "        .from('employee_logins')",
    '  const { data } = await service.from("employee_logins").select("id").eq("user_id", userId)',
    // Other tables, and other writes of either column alone.
    "    .from('employee_absence_requests')",
    "    .from('employees')",
    "  'employee_logins',",
    '    .update({ revoked_at: new Date().toISOString(), revoked_by: args.revokedBy, token_hash: null })',
    '    .update({ accepted_at: at })',
    '    .insert({ company_id: companyId, user_id: userId, role })',
    // A comment is not a write.
    "// reads .from('employee_logins') and sets accepted_at",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
