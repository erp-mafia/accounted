export default {
  rule: 'underlag-fetch-going',
  says: "The underlag of a company that moved in are on their way while somebody carries on the fetch from the previous program, and from the register import until the server has started one. A fetch that waits for a person, that the server gave up, or that has been silent for two hours is not.",
  home: 'src/lib/providers/underlag-fetch.ts: readUnderlagFetch',
  why: "A closed or locked year takes no documents, so a door that closes one without asking leaves out every file that is still on its way.",
  match: [/['"]document_import_run['"]/],
  sanctioned: ['lib/providers/underlag-fetch.ts', 'extensions/general/arcim-migration/lib/document-import-run.ts'],
  allowed: {
    'lib/notices/categories.ts': 'asks whether a run ended without the files on the verifikat and needs a reconnect; it closes nothing.',
    'extensions/general/mcp-server/migration-underlag-status.ts': 'tells an agent what the latest run brought and left, for one provider; it closes nothing.',
  },
}
