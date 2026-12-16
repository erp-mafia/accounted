export default {
  rule: 'locked-write-retry',
  says: 'A write the database refuses with lock_not_available (55P03, a NOWAIT row lock another transaction holds for a moment, such as an SIE import holding a verifikat\'s year) is read by isLockNotAvailable; a writer nobody waits on tries it again through retryWhileLocked, and one a person or an agent waits on keeps the SQLSTATE so the answer is retryable.',
  home: 'src/lib/supabase/retry-while-locked.ts: isLockNotAvailable, retryWhileLocked',
  why: 'The underlag import counted such a file failed and the bank sweep counted such a link failed, both for good, while a person\'s document link was answered as not retryable; the retry first lived inside the underlag import alone.',
  match: [
    // A second copy of the retry loop.
    /(?:function|const)\s+retryWhileLocked\b/,
    // The SQLSTATE compared by hand instead of isLockNotAvailable.
    /\.code\s*[!=]==?\s*(?:['"]55P03['"]|LOCK_NOT_AVAILABLE\b)/,
  ],
  sanctioned: ['lib/supabase/retry-while-locked.ts'],
  allowed: {
    'lib/import/opening-balance/review.ts':
      'A refusal answered to the person as OB_REVIEW_CHANGED with the serialization and state codes: the review is read again before it is confirmed, never retried blind.',
  },
}
