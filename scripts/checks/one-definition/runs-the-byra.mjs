export default {
  rule: 'runs-the-byra',
  says: 'A person runs a byrå as its owner, or as an admin who reaches every client company; an admin limited to chosen companies counts as a member in what spans the clients.',
  home: 'src/lib/company/member-company-access.ts: runsByra() (the database: user_is_team_admin(), byra_time_teams())',
  why: 'Pages and routes that asked only for the role would show a limited admin the clients an owner keeps them out of: in billing, in the team\'s hours, in Åtkomst and in the invitations.',
  match: [
    /role\s*===\s*'(?:owner|admin)'.*all_companies/,
    /all_companies.*role\s*===\s*'(?:owner|admin)'/,
  ],
  sanctioned: ['lib/company/member-company-access.ts'],
  allowed: {
    'app/api/team/members/[id]/route.ts': 'Asks whether the person being changed is a limited admin, whom only an owner changes.',
    'components/settings/TeamPanel.tsx': 'The same question for the roster row, so it offers what the route allows.',
  },
}
