export default {
  rule: 'agent-questions-consent',
  says: "Whether Accounted's question agent may ask a company, and send its questions on WhatsApp, is the company's answer on company_settings with the question list switched on, read and written only through lib/questions/consent.ts.",
  home: 'src/lib/questions/consent.ts: companiesAllowingAgentQuestions, readAgentQuestionsConsent, answerColumns, awaitsAgentQuestionsAnswer',
  why: 'The answer gates the WhatsApp send, the reads that collect whom to send to, the agent briefing, the ask on Hem and the settings row; a door that read the column on its own could send to a company that never said yes, or outside the question list rollout.',
  match: [/agent_questions_allowed/, /agent_questions_decided_(?:at|by)/],
  sanctioned: ['lib/questions/consent.ts'],
}
