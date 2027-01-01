/**
 * One sample of every typed bookkeeping error the guard isBookkeepingError
 * accepts, with the details it answers with. Shared by the tests that judge
 * each door: refusal-answers.test.ts (errorResponse, getStructuredError,
 * bookkeepingErrorResponse) and the Skatteverket extension's booking route.
 *
 * A class added to the guard gets a row here: refusal-answers.test.ts fails
 * until it has one, and then until every door answers what the row says.
 */
import {
  AccountsNotInChartError,
  AccrualDraftPostedByScheduleError,
  AccruedCostPeriodInvalidError,
  AccruedCostPeriodLockedError,
  AccruedIncomePeriodInvalidError,
  AccruedIncomePeriodLockedError,
  BookedSalaryRunStornoError,
  BookingReviewLimitError,
  BookingReviewRequiredError,
  BookkeepingDatabaseError,
  CannotCancelNonDraftError,
  CannotCorrectNonPostedError,
  CannotEditNonDraftError,
  CannotReverseCollectedPaymentError,
  CannotReverseNonPostedError,
  CannotReverseStornoError,
  CorrectionBankAccountChangedError,
  CorrectionChainTooDeepError,
  CurrencyRevaluationAlreadyExistsError,
  CutoffCarryCorrectionRefusedError,
  CutoffCarryReversalDateError,
  DeferralPeriodPastError,
  DepreciationCorrectionOwnFlowError,
  DimensionValidationError,
  EntryAlreadyReversedError,
  EntryDateOutsideFiscalPeriodError,
  FiscalPeriodNotFoundError,
  ImportVatWithoutBaseError,
  InvalidMappingResultError,
  IssuedInvoiceStornoError,
  JournalEntryNotBalancedError,
  JournalEntryNotFoundError,
  JournalLineBothSidesNonZeroError,
  JournalLineNegativeAmountError,
  K3TransitionCorrectionOwnFlowError,
  CurrencyRevaluationCorrectionOwnFlowError,
  KontantmetodCarryHasSettlementsError,
  MandatoryDimensionMissingError,
  MeaninglessCorrectionError,
  MigratedDeductionHeldByRequestError,
  MonthlyRevaluationCorrectionRefusedError,
  MonthlyRevaluationPostedInPairError,
  MonthlyRevaluationHalfStandsError,
  MonthlyRevaluationStornoRefusedError,
  NoOpenPeriodForDateError,
  OpeningBalanceCorrectionOwnFlowError,
  PaidExpenseClaimStornoError,
  RegisteredExpenseClaimStornoError,
  ReversalHookMissingError,
  RevaluationDayNotOverError,
  SalaryRunCorrectionOwnFlowError,
  SIESourceVoucherTakenError,
  SupplierInvoiceRegistrationCreditedError,
  SupplierInvoiceRegistrationHasPaymentsError,
  TargetPeriodClosedError,
  TargetPeriodLockedError,
  TransactionLinesNotBalancedError,
  TransactionMissingSekValueError,
  UnattendedCommitLimitExceededError,
  WithdrawnInvoiceStornoError,
  UnexplainedPaidStornoError,
} from '../errors'

export interface RefusalSample {
  error: Error & { code: string }
  /** What the refusal carries beside its code and sentence; absent when it carries nothing. */
  details?: Record<string, unknown>
}

const BLOCKED_MONTH_END = [{ date: '2026-01-31', reason: 'period_locked_at_set' as const }]
const UNKNOWN_DIMENSION_VALUE = [{ sie_dim_no: '6', code: 'X', reason: 'unknown_value' as const }]
const MISSING_DIMENSION = [{ account_number: '5010', sie_dim_no: '6', dimension_name: 'Projekt' }]

export const REFUSAL_SAMPLES: RefusalSample[] = [
  { error: new AccountsNotInChartError(['2512']), details: { account_numbers: ['2512'] } },
  { error: new JournalEntryNotBalancedError(100, 80), details: { totalDebit: 100, totalCredit: 80, kind: 'draft' } },
  {
    error: new JournalLineNegativeAmountError('3740', -1, 0),
    details: { accountNumber: '3740', debitAmount: -1, creditAmount: 0 },
  },
  {
    error: new JournalLineBothSidesNonZeroError('1930', 1, 1),
    details: { accountNumber: '1930', debitAmount: 1, creditAmount: 1 },
  },
  { error: new FiscalPeriodNotFoundError() },
  {
    error: new EntryDateOutsideFiscalPeriodError('2024-06-15', '2025', '2025-01-01', '2025-12-31'),
    details: { entryDate: '2024-06-15', periodName: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' },
  },
  { error: new JournalEntryNotFoundError() },
  { error: new CannotReverseNonPostedError('draft'), details: { currentStatus: 'draft' } },
  { error: new CannotReverseStornoError('storno'), details: { sourceType: 'storno' } },
  { error: new CannotReverseCollectedPaymentError() },
  { error: new CannotCorrectNonPostedError('draft'), details: { currentStatus: 'draft' } },
  { error: new CannotEditNonDraftError('posted'), details: { currentStatus: 'posted' } },
  { error: new CannotCancelNonDraftError('posted'), details: { currentStatus: 'posted' } },
  { error: new EntryAlreadyReversedError() },
  { error: new MigratedDeductionHeldByRequestError('invoice-1'), details: { invoiceId: 'invoice-1' } },
  { error: new ReversalHookMissingError('invoice_created'), details: { sourceType: 'invoice_created' } },
  {
    error: new SupplierInvoiceRegistrationHasPaymentsError('supplier-invoice-1'),
    details: { supplierInvoiceId: 'supplier-invoice-1' },
  },
  { error: new IssuedInvoiceStornoError('invoice-1'), details: { invoiceId: 'invoice-1' } },
  { error: new BookedSalaryRunStornoError('salary-run-1'), details: { salaryRunId: 'salary-run-1' } },
  {
    error: new WithdrawnInvoiceStornoError('invoice-1', 'credited'),
    details: { invoiceId: 'invoice-1', invoiceStatus: 'credited' },
  },
  {
    error: new UnexplainedPaidStornoError('invoice-1', 'F-1001', 'customer'),
    details: { invoiceId: 'invoice-1', invoiceNumber: 'F-1001', invoiceKind: 'customer' },
  },
  {
    error: new SupplierInvoiceRegistrationCreditedError('supplier-invoice-1'),
    details: { supplierInvoiceId: 'supplier-invoice-1' },
  },
  { error: new RegisteredExpenseClaimStornoError('claim-1'), details: { expenseClaimId: 'claim-1' } },
  { error: new PaidExpenseClaimStornoError('claim-1'), details: { expenseClaimId: 'claim-1' } },
  { error: new CurrencyRevaluationAlreadyExistsError() },
  { error: new InvalidMappingResultError('1930', null), details: { debitAccount: '1930', creditAccount: null } },
  {
    error: new TransactionMissingSekValueError('transaction-1', 'CAD', '2026-01-15'),
    details: { transactionId: 'transaction-1', currency: 'CAD', date: '2026-01-15' },
  },
  {
    error: new TransactionLinesNotBalancedError('transaction-1', 100, 80, true),
    details: { transactionId: 'transaction-1', totalDebit: 100, totalCredit: 80, fromLinePattern: true },
  },
  { error: new UnattendedCommitLimitExceededError(5000, 1000), details: { attempted: 5000, limit: 1000 } },
  { error: new BookingReviewRequiredError('entry-1'), details: { journal_entry_id: 'entry-1' } },
  { error: new AccrualDraftPostedByScheduleError('entry-1'), details: { journal_entry_id: 'entry-1' } },
  { error: new MonthlyRevaluationPostedInPairError('entry-1'), details: { journal_entry_id: 'entry-1' } },
  { error: new MonthlyRevaluationCorrectionRefusedError('entry-1'), details: { journal_entry_id: 'entry-1' } },
  {
    error: new MonthlyRevaluationStornoRefusedError('entry-1', 'own_date_only', '2026-06-30', '2026-07-15'),
    details: { journal_entry_id: 'entry-1', reason: 'own_date_only', entry_date: '2026-06-30', storno_date: '2026-07-15' },
  },
  {
    error: new MonthlyRevaluationStornoRefusedError('entry-2', 'month_end_locked', '2026-07-01', '2026-06-30'),
    details: { journal_entry_id: 'entry-2', reason: 'month_end_locked', entry_date: '2026-07-01', month_end: '2026-06-30' },
  },
  {
    error: new MonthlyRevaluationHalfStandsError('entry-3', '2026-07-01', '2026-06-30', '2026-09-30'),
    details: { journal_entry_id: 'entry-3', entry_date: '2026-07-01', month_end: '2026-06-30', closing_date: '2026-09-30' },
  },
  {
    error: new RevaluationDayNotOverError('2026-12-31', '2027-01-01'),
    details: { closing_date: '2026-12-31', first_day: '2027-01-01' },
  },
  { error: new BookingReviewLimitError(5000, 1000), details: { amount_sek: 5000, limit_sek: 1000 } },
  { error: new BookkeepingDatabaseError('commit_entry', 'connection reset'), details: { operation: 'commit_entry' } },
  {
    error: new SIESourceVoucherTakenError('duplicate key value violates unique constraint "journal_import_source_owned_idx"', 'A762'),
    details: { operation: 'import_sie_chunk', pgCode: '23505' },
  },
  { error: new MeaninglessCorrectionError('identical_to_original'), details: { reason: 'identical_to_original' } },
  { error: new CorrectionChainTooDeepError(3, 'A12'), details: { depth: 3, chainRootVoucher: 'A12' } },
  { error: new NoOpenPeriodForDateError('2026-01-15'), details: { date: '2026-01-15' } },
  { error: new TargetPeriodClosedError('2026-01-15'), details: { date: '2026-01-15' } },
  {
    error: new TargetPeriodLockedError('2026-01-15', '2026-01-31'),
    details: { date: '2026-01-15', lockDate: '2026-01-31' },
  },
  {
    error: new AccruedCostPeriodInvalidError('2026-01-01', '2026-02-28', '2026-02-10'),
    details: { periodStart: '2026-01-01', periodEnd: '2026-02-28', invoiceDate: '2026-02-10' },
  },
  { error: new AccruedCostPeriodLockedError(BLOCKED_MONTH_END), details: { blocked: BLOCKED_MONTH_END } },
  {
    error: new AccruedIncomePeriodInvalidError('2026-01-01', '2026-02-28', '2026-02-10'),
    details: { periodStart: '2026-01-01', periodEnd: '2026-02-28', invoiceDate: '2026-02-10' },
  },
  { error: new AccruedIncomePeriodLockedError(BLOCKED_MONTH_END), details: { blocked: BLOCKED_MONTH_END } },
  {
    error: new DeferralPeriodPastError('expense', '2026-01-01', '2026-01-31', '2026-03-10', '1790', '2990'),
    details: {
      periodStart: '2026-01-01',
      periodEnd: '2026-01-31',
      invoiceDate: '2026-03-10',
      balanceAccount: '1790',
      suggestedAccount: '2990',
    },
  },
  {
    error: new DeferralPeriodPastError('revenue', '2026-01-01', '2026-01-31', '2026-03-10', null, '1790'),
    details: {
      periodStart: '2026-01-01',
      periodEnd: '2026-01-31',
      invoiceDate: '2026-03-10',
      balanceAccount: null,
      suggestedAccount: '1790',
    },
  },
  {
    error: new CutoffCarryReversalDateError('2025-12-31', '2026-02-01'),
    details: { carryDate: '2025-12-31', reversalDate: '2026-02-01' },
  },
  { error: new KontantmetodCarryHasSettlementsError('invoice-1'), details: { invoiceId: 'invoice-1' } },
  { error: new CutoffCarryCorrectionRefusedError() },
  { error: new OpeningBalanceCorrectionOwnFlowError('period-1'), details: { fiscalPeriodId: 'period-1' } },
  { error: new SalaryRunCorrectionOwnFlowError('salary-run-1'), details: { salaryRunId: 'salary-run-1' } },
  { error: new DepreciationCorrectionOwnFlowError('asset-1'), details: { assetId: 'asset-1' } },
  { error: new K3TransitionCorrectionOwnFlowError('entry-1'), details: { journal_entry_id: 'entry-1' } },
  { error: new CurrencyRevaluationCorrectionOwnFlowError('entry-1'), details: { journal_entry_id: 'entry-1' } },
  {
    error: new ImportVatWithoutBaseError(['2615'], 'Importmomsen på 2615 saknar beskattningsunderlag.'),
    details: { import_vat_accounts: ['2615'] },
  },
  {
    error: new CorrectionBankAccountChangedError('1930', ['1940'], 'Bankraden bokför 1930: rättelsen kan inte flytta den till 1940.'),
    details: { bank_account: '1930', moved_to: ['1940'] },
  },
  { error: new DimensionValidationError(UNKNOWN_DIMENSION_VALUE), details: { issues: UNKNOWN_DIMENSION_VALUE } },
  { error: new MandatoryDimensionMissingError(MISSING_DIMENSION), details: { violations: MISSING_DIMENSION } },
]
