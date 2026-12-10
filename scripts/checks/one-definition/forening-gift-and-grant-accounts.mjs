export default {
  rule: 'forening-gift-and-grant-accounts',
  says: 'An ideell förening\'s gåvor och bidrag are the accounts 3980-3989 and 3993: the förenklat årsbokslut\'s Gåvor och bidrag post and INK3R 6.3 both read them from one list, and the accounts INK3R leaves on 6.5 (3988, an open question) are named next to it.',
  home: 'src/lib/bookkeeping/bas-data/forening-gift-and-grant-accounts.ts: FORENING_GIFT_AND_GRANT_ACCOUNT_RANGES, isForeningGiftOrGrantAccount, INK3R_GIFT_AND_GRANT_EXCEPTIONS, isInk3GiftOrGrantAccount, PUBLIC_GRANT_ACCOUNT_RANGE (3980-3989 alone, read by the K3 principle for offentliga bidrag)',
  why: 'The förenklat årsbokslut put 3980-3989 and 3993 on Gåvor och bidrag while INK3 put the same accounts on 6.5 Övriga intäkter.',
  match: [
    /['"]3980['"]\s*,\s*['"]3989['"]/,
    /['"]3993['"]\s*,\s*['"]3993['"]/,
    /start:\s*['"]3980['"]/,
  ],
  sanctioned: ['lib/bookkeeping/bas-data/forening-gift-and-grant-accounts.ts'],
}
