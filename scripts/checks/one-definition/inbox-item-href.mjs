export default {
  rule: 'inbox-item-href',
  says: 'An inbox item opens at one address: the new Inkorg page with the item in its focus view inside that rollout, the workspace outside it.',
  home: 'src/lib/inkorg/flag.ts: inboxItemHref',
  why: 'The upload answer, the command palette and Arkiv each sent a person to an item in the inbox, and a link built by hand for one page would land on the other page for a company outside the rollout.',
  match: [
    // The focus query written onto the new page's address by hand.
    /\$\{INKORG_HREF\}\?\$\{INKORG_FOCUS_QUERY\}=/,
  ],
  sanctioned: ['lib/inkorg/flag.ts'],
  allowed: {
    'components/dashboard/AttGoraSection.tsx': 'the first item of the queue (INKORG_FOCUS_FIRST), not one item, and only on the new page.',
  },
}
