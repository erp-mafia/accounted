export default {
  rule: 'imported-voucher-dated-ahead',
  says: 'An imported verifikat dated after the Swedish day it was imported says nothing about how far the imported books reach; a reader asks importedVoucherDatedAhead.',
  home: 'src/lib/bookkeeping/imported-voucher-dated-ahead.ts: importedVoucherDatedAhead',
  why: 'The bank feed start passed such vouchers over while the migrated-ledger end counted them, so preliminary depreciation dated to year end made the whole year read as already booked.',
  match: [/entry_date\s*(?:<=|>)\s*todayIsoStockholm\(new Date\([^)]*created_at/],
  sanctioned: ['lib/bookkeeping/imported-voucher-dated-ahead.ts'],
  allowed: {},
}
