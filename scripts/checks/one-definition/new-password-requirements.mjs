const PASSWORD_NAME = String.raw`(?:\w*[pP]assword(?:Value)?|pwd?)`
const TWO_OR_MORE = String.raw`(?:[2-9]|1\d)`
const NOT_ALPHANUMERIC = String.raw`\/\[\^(?:a-zA-Z0-9|A-Za-z0-9|0-9a-zA-Z|0-9A-Za-z)\]\/\w*`

export default {
  rule: 'new-password-requirements',
  says: 'Which passwords a person may choose, and which characters count as special, is one rule for every form and for both routes that save one. Signing in never asks it.',
  home: 'src/lib/auth/new-password.ts: isStrongPassword, passwordRequirements, PASSWORD_SYMBOLS',
  why: 'Four copies took any character outside A-Z and 0-9 for a special one, so a password with only å, ä or ö passed every form and was then refused by the auth server.',
  match: [
    // A character test, or a least length, on something named as a password.
    new RegExp(String.raw`\.test\(\s*(?:[\w$]+\??\.)*${PASSWORD_NAME}\s*\)`),
    new RegExp(String.raw`\b${PASSWORD_NAME}\??\.(?:match|search)\(`),
    new RegExp(String.raw`\b${PASSWORD_NAME}(?:\.trim\(\))?[\])]?\.length\s*(?:>=?|<=?)\s*${TWO_OR_MORE}`),
    new RegExp(String.raw`\b${PASSWORD_NAME}:\s*z\.string\(\)(?:\.\w+\([^)]*\))*\.min\(\s*${TWO_OR_MORE}`),
    // The same test in a schema, where the value has any name. Negated it is
    // another rule: nothing but letters and digits.
    new RegExp(String.raw`(?<!!)${NOT_ALPHANUMERIC}\.test\(\s*v\s*\)`),
    new RegExp(String.raw`\.refine\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*${NOT_ALPHANUMERIC}\.test\(\s*\1\s*\)`),
    new RegExp(String.raw`\.regex\(\s*${NOT_ALPHANUMERIC}`),
    // The least length as a constant of its own, or on the field.
    /\b\w*(?:MIN\w*PASSWORD|PASSWORD\w*MIN)\w*\s*=\s*\d/,
    /\bminLength=\{\s*8\s*\}/,
    // All of it in one expression: /^(?=.*[a-z])(?=.*[A-Z])...$/.
    /\(\?=\.\*\[(?:a-z|A-Z)\]\)/,
    // The list of special characters again, as a string or a character class.
    /!@#\\?\$%/,
  ],
  sanctioned: ['lib/auth/new-password.ts'],
}
