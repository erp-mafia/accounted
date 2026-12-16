export default {
  rule: 'invitation-new-link',
  says: 'A company or team invitation that exists gets a new link, and the mail with it, only through reissueInvitation, whoever asks for it.',
  home: 'src/lib/company/reissue-invitation.ts: reissueInvitation',
  why: 'The two re-send routes each rotated the token and mailed it on their own; the invited person asking for a new link would have been a third copy, on a public door.',
  match: [/\bgenerateInviteToken\(/],
  sanctioned: ['lib/company/reissue-invitation.ts'],
  allowed: {
    'app/api/company/members/invite/route.ts': 'creates the invitation; inviting the same address again also sets its role and opens a closed one',
    'app/api/team/invite/route.ts': 'creates the invitation; inviting the same address again also sets its role and companies and opens a closed one',
  },
  // Other links (bank consent, signing, attest, an employee's login) have their own token functions of this name.
  scan: ['app/api/company/', 'app/api/team/', 'lib/company/'],
}
