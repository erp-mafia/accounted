export default {
  rule: 'new-password-requirements',
  says: 'Which passwords a person may choose, and which characters count as special, is one rule for every form and for the route that saves it.',
  home: 'src/lib/auth/new-password.ts: isStrongPassword, passwordRequirements, PASSWORD_SYMBOLS',
  why: 'Four copies took any character outside A-Z and 0-9 for a special one, so a password with only å, ä or ö passed every form and was then refused by the auth server.',
  match: [/\[\^a-zA-Z0-9\]\/\.test\(\s*(?:\w*[pP]assword\w*|pw|v)\s*\)/],
  sanctioned: ['lib/auth/new-password.ts'],
  allowed: {},
}
