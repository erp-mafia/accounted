export default {
  rule: 'skips-duplicate-check',
  says: 'Whether approving a proposal skips the check for double booking (allow_duplicate, allow_duplicate_ids, force, or the verifikat it says is another payment) is asked of skipsDuplicateCheck.',
  home: 'src/lib/pending-operations/duplicate-skip.ts: skipsDuplicateCheck',
  why: 'The routine groups of the bulk approval and the record of a skipped check each read the flags by hand, and the approvals of several asked neither, so a proposal staged past the warning was booked along with the rest.',
  match: [
    // One flag or the other, read off a stored proposal's params.
    /params\.(?:allow_duplicate|force)\s*===\s*true\s*\|\|\s*(?:\w+\.)*params\.(?:allow_duplicate|force)\s*===\s*true/,
  ],
  sanctioned: ['lib/pending-operations/duplicate-skip.ts'],
}
