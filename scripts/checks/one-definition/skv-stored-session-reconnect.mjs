export default {
  rule: 'skv-stored-session-reconnect',
  says: "Whether a person's stored Skatteverket session needs a new BankID login now (flagged needs_reconsent, or expired with no usable refresh left) is read from its token row by storedSkvSessionNeedsReconnect.",
  home: 'src/lib/notices/predicates.ts: storedSkvSessionNeedsReconnect',
  why: 'The skv_disconnected notice read the row by hand and the declaration-day reminder was about to copy it; a copy that drifts asks a person to reconnect a live session, or stays quiet about a dead one.',
  match: [/isSkvSessionRefreshable\(/],
  sanctioned: ['lib/notices/predicates.ts', 'lib/skatteverket/session-lifetime.ts'],
  allowed: {
    'extensions/general/skatteverket/index.ts': 'the /status route answers expired and canRefresh as separate fields for the panels, not the verdict',
    'extensions/general/mcp-server/skv-connection-health.ts': "whether the caller's own session can serve a filing call this minute, where a still-valid access token is live whatever its refresh window",
  },
}
