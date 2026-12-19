export default {
  rule: 'suggested-voucher-date',
  says: 'A new typed verifikat opens on the date of the last verifikat in its series while that says where the person is (registered today or yesterday, or a year that does not hold today), never on a locked date or one after today; otherwise on today.',
  home: 'src/lib/bookkeeping/suggested-voucher-date.ts: readSuggestedVoucherDate',
  why: "The form opened on today's date each time, so a person registering older underlag set the date by hand on every verifikat.",
  match: [
    // setEntryDate(lastVoucher.entry_date), setEntryDate(previousEntry?.entry_date ?? today): the last verifikat's date taken by hand.
    /\bsetEntryDate\(\s*(?:last|latest|previous|prev)\w*\??\.(?:entry_date|entryDate)\b/,
    // useState(lastEntry?.entry_date ?? ...): the same, as the form opens.
    /\[entryDate,\s*\w+\]\s*=\s*useState\([^)]*\b(?:last|latest)\w*\??\.(?:entry_date|entryDate)\b/,
  ],
  sanctioned: ['lib/bookkeeping/suggested-voucher-date.ts', 'components/bookkeeping/use-voucher-run.ts'],
}
