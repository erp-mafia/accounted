/** Who the record of a skipped duplicate warning names as the one who asked for it. */
import { describe, expect, it } from 'vitest'
import { runWithActor } from '../actor-context-node'
import { actingAuditActor, skipRequestRecord } from '../acting-actor'

const asked = { pending_operation_id: 'op-1', user_id: 'user-2', actor_type: 'mcp_oauth', actor_label: 'Claude' }

describe('skipRequestRecord', () => {
  it('names who staged the proposal, beside the person who approved it', async () => {
    await runWithActor({ type: 'user', userId: 'user-1', skipRequestedBy: asked }, async () => {
      expect(skipRequestRecord()).toEqual({ requested_by: asked })
      expect(actingAuditActor('user-1')).toEqual({ user_id: 'user-1', actor_type: 'user' })
    })
  })

  it('is empty when whoever acts chose it, and outside a scope', async () => {
    expect(skipRequestRecord()).toEqual({})
    await runWithActor({ type: 'user', userId: 'user-1' }, async () => expect(skipRequestRecord()).toEqual({}))
  })

  it('leaves out a label the history refuses, never the record', async () => {
    const label = ['850101', '0000'].join('-')
    await runWithActor({ type: 'user', skipRequestedBy: { ...asked, actor_label: label } }, async () =>
      expect(skipRequestRecord()).toEqual({ requested_by: { ...asked, actor_label: null } }),
    )
  })
})
