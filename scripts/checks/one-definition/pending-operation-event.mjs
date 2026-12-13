export default {
  rule: 'pending-operation-event',
  says: 'A pending_operation.* event is sent by emitProposalsCreated and emitProposalsResolved, which read which one from the task state and carry ids and state only.',
  home: 'src/lib/pending-operations/events.ts: emitProposalsCreated, emitProposalsResolved',
  why: 'Proposals are staged and ended in many files; a payload built beside one of them could send a title or a preview, with names and pay in it, to every outside receiver.',
  match: [/type:\s*['"]pending_operation\.\w+['"]/],
  sanctioned: ['lib/pending-operations/events.ts'],
  allowed: {
    'lib/events/types.ts': 'The events in the union of core events: their types, not an emit.',
    'lib/webhooks/public-events.ts': 'The entries of the public webhook catalogue: which events are delivered, not an emit.',
  },
}
