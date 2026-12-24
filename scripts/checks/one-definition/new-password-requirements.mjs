const PASSWORD_NAME = String.raw`(?:\w*[pP]assword(?:Value)?|pwd?)`
const TWO_OR_MORE = String.raw`(?:[2-9]|1\d)`

export default {
  rule: 'new-password-requirements',
  says: 'Which passwords a person may choose, and which characters count as special, is one rule for every form and for both routes that save one. Signing in never asks it.',
  home: 'src/lib/auth/new-password.ts: isStrongPassword, passwordRequirements, PASSWORD_SYMBOLS',
  why: 'Four copies took any character outside A-Z and 0-9 for a special one, so a password with only å, ä or ö passed every form and was then refused by the auth server.',
  match: [
    // A character test, or a least length, on something named as a password.
    new RegExp(String.raw`\.test\(\s*(?:[\w$]+\??\.)*${PASSWORD_NAME}\s*\)`),
    new RegExp(String.raw`\b${PASSWORD_NAME}\??\.(?:match|search)\(`),
    new RegExp(String.raw`\b${PASSWORD_NAME}\]?\.length\s*(?:>=?|<=?)\s*${TWO_OR_MORE}`),
    new RegExp(String.raw`\b${PASSWORD_NAME}:\s*z\.string\(\)(?:\.\w+\([^)]*\))*\.min\(\s*${TWO_OR_MORE}`),
    // The same test in a schema, where the value is only v. Negated it is
    // another rule: nothing but letters and digits.
    /(?<!!)\/\[\^(?:a-zA-Z0-9|A-Za-z0-9|0-9a-zA-Z|0-9A-Za-z)\]\/\w*\.test\(\s*v\s*\)/,
    // The list of special characters again, as a string or a character class.
    /!@#\\?\$%/,
  ],
  sanctioned: ['lib/auth/new-password.ts'],
}
