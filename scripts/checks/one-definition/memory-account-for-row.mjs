export default {
  rule: 'memory-account-for-row',
  says: 'Which account the facts a company saved for its agents name for a bank row is decided in one module: the numbers in a fact that are accounts, when a fact speaks of the row, and that the facts name one account; the facts themselves come through SAVED_FACTS.',
  home: 'src/lib/transactions/memory-account.ts: accountNumbersIn, memoryAccountsFor (facts: lib/composition/saved-facts.ts SAVED_FACTS)',
  why: 'The briefing gave an agent the saved fact while the proposals never read it, so the agent was told one account and the suggestion engine offered another; a second reader in the proposals would decide what a fact names its own way.',
  match: [/\.from\(\s*['"]agent_memory['"]\s*\)/],
  // The proposals and the assistant's slate; the agent's own context reads the facts for other ends.
  scan: ['lib/transactions', 'lib/agent/categorize', 'lib/bookkeeping', 'lib/categories', 'lib/suggestion-log'],
}
