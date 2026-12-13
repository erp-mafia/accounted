export default {
  rule: 'second-step-required',
  says: 'A change the auth server refuses because this session has not passed the second step is recognised in one way, so every form sends the person to the code page and back.',
  home: 'src/lib/auth/second-step.ts: needsSecondStep',
  why: 'The password form searched the text for "AAL2", the two-factor row had a function of its own and the e-mail form had nothing, so a person who changed their sign-in e-mail was shown the provider\'s English sentence and no way on.',
  match: [
    // The auth server's code, compared or answered by hand.
    /['"`]insufficient_aal['"`]/,
    // Its English sentence searched for the level.
    /\.(?:includes|indexOf|search|match)\(\s*['"`/]\\?b?AAL2/i,
    /\/[^/]*aal2[^/]*\/[a-z]*\.test\(/i,
  ],
  sanctioned: ['lib/auth/second-step.ts'],
}
