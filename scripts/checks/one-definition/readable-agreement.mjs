export default {
  rule: 'readable-agreement',
  says: "An employment agreement says what an employee is paid, so a key reads and changes it with payroll:read; in the archive that goes for one registered by hand, since a document that says it is read with documents:read. What was recorded about it stays so when its kind is changed. The people in the company graph, with what the salary runs paid them, take the same scope.",
  home: 'src/lib/auth/readable-agreement.ts: readsAgreement, readsArchivedAgreement, withheldInArchive for the facts about them, EMPLOYMENT for the kind and AGREEMENT_TAKES_PAYROLL_READ for the refusal; graphAsReadBy in src/lib/arkiv/graph/readable.ts for the graph',
  why: 'The agreements are read with companies:read and the archive with documents:read: a new door that answers them as they are stored gives out a salary.',
  match: [
    /\.from\(['"]agreement(?:s|_obligations)['"]\)/,
    /\b(?:getCompanyGraph|buildArkivMap)\(/,
    /\bkind\b[^\n]{0,20}['"]employment['"]/,
  ],
  sanctioned: ['lib/auth/readable-agreement.ts', 'lib/arkiv/graph/readable.ts'],
  allowed: {
    'extensions/general/mcp-server/arkiv-tools.ts': 'the record and its facts ask assertReadsSubject, the neighbourhood goes through graphAsReadBy; the other reads name agreements by title and kind.',
    'extensions/general/mcp-server/resources/arkiv-graph.ts': 'answers the graph through graphAsReadBy.',
    'extensions/general/mcp-server/resources/arkiv-map.ts': "hands buildArkivMap the key's scopes.",
    'extensions/general/mcp-server/server.ts': 'the briefing counts the agreements and names them by title.',
    'lib/agent-skills/agent-bundle.ts': 'a start package names an agreement by readsAgreement and the scopes of the key that asks.',
    'lib/commitments/agreements.ts': "every read and change goes by readsAgreement and the caller's scopes.",
    'lib/reports/behandlingshistorik.ts': 'asks which agreements neither are nor were employment agreements, to tell their facts to every key.',
  },
  scan: ['app/api/v1/', 'extensions/general/mcp-server/', 'lib/agent-skills/', 'lib/commitments/', 'lib/operations/', 'lib/reports/'],
}
