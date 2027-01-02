/**
 * What an import that adds a file to an imported year does, whatever was
 * chosen: it books the file's new verifikat, and leaves the year, its opening
 * balance and its accounts' names as they are. The job seals these
 * (appendJobOptions) and the wizard's last step shows them, so this module has
 * no imports a browser could not take.
 */
export const SIE_APPEND_OPTIONS = {
  createFiscalPeriod: false,
  importOpeningBalances: false,
  importTransactions: true,
  updateAccountNames: false,
} as const
