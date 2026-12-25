export default {
  rule: 'storable-text',
  says: 'Text from outside is kept without control characters (tab, line feed and carriage return stay) and with U+FFFD for half a surrogate pair.',
  home: 'src/lib/invariants/storable-text.ts: storableText, storableJson',
  why: 'The rule was written out in six places and one of them knew only U+0000, while the mail door had none: a NUL in a mail made Postgres refuse the receipt, and the error row that should have shown it.',
  match: [
    /\[\\(?:u00|x)00-\\(?:u00|x)08\\(?:u00|x)0[Bb]/,
    // Only U+0000: the copy that knew too little.
    /\/\\(?:u0000|x00|0)\/[gu]*[,)\s]|\breplace(?:All)?\(\s*['"`]\\(?:u0000|x00|0)['"`]/,
  ],
  sanctioned: ['lib/invariants/storable-text.ts'],
  allowed: {
    'lib/bokslut/ixbrl/document/xml.ts': 'the characters XML 1.0 forbids, a rule of its own.',
    'lib/reports/income-tax-xbrl/instance.ts': 'the characters XML 1.0 forbids, a rule of its own.',
  },
}
