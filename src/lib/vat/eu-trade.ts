/**
 * Trade with other EU countries as the momsdeklaration shows it lives with the
 * declaration in the ledger kernel (lib/reports/eu-trade.ts), where the
 * deadline calendar may read it. Re-exported here for the VAT readers.
 */
export {
  euTradeInRutor,
  formatEuTradeBoxes,
  hasEuTrade,
} from '@/lib/reports/eu-trade'
