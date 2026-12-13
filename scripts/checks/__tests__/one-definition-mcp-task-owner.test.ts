/**
 * The MCP task owner guard catches a door that reads or writes mcp_tasks
 * itself, on one line or as the start of a chain, and leaves a door that asks
 * the home and a comment that names the table.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/mcp-task-owner.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('mcp-task-owner', () => {
  it.each([
    "const { data: taskRow } = await supabase.from('mcp_tasks').select('*').eq('id', taskId).eq('user_id', userId).single()",
    "        .from('mcp_tasks')",
    'await service.from("mcp_tasks").update({ status: "cancelled" }).eq("id", taskId)',
    'const read = supabase.from( `mcp_tasks` ).select(TASK_COLUMNS)',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const taskRow = await readOwnMcpTask(supabase, taskId, { userId, apiKeyId, companies: effectiveCompanyRestriction(actor) })',
    'await cancelOwnMcpTask(supabase, taskId, owner)',
    "// tasks/get reads .from('mcp_tasks') only through readOwnMcpTask",
    "const { data } = await supabase.from('mcp_tasks_archive').select('id')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
