import type { SupabaseClient } from '@supabase/supabase-js'
import { withSIEPeriodRead } from '@/lib/import/sie-period-read'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { fetchEntryLines, fetchLinesByEntryIds, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { getBranding } from '@/lib/branding/service'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { getOpeningBalances } from './opening-balances'
import { excludeYearEndChain, fetchYearEndEntryIds, generateTrialBalance } from './trial-balance'
import { resolvePreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import { isAretsResultatAccount, isResultatkonto } from '@/lib/bookkeeping/bas-data/result-accounts'
import { isResultClosingDay } from '@/lib/bookkeeping/result-closing-day'
import type { SIEExportOptions, JournalEntry, JournalEntryLine, BASAccount } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

const log = createLogger('reports:sie-export')

function sanitizeProgramName(str: string): string {
  return str.replace(/"/g, '').replace(/[\r\n]/g, ' ').substring(0, 60)
}

/**
 * Generate SIE4 export file
 *
 * SIE (Standard Import Export) is the Swedish standard format for
 * transferring accounting data between systems.
 *
 * Format: CP437 encoded text file (we'll use UTF-8 as modern systems accept it)
 * Line format: #TAG field1 field2 ...
 */
// Code page 437, bytes 0x80-0xFF in order: the character at index i is byte
// 0x80 + i (the last one, 0xFF, is the no-break space). The whole upper half
// of the code page, so every character PC8 can carry is carried and only what
// it cannot represent becomes '?'. A hand-picked list of letters wrote "·" in
// a verifikat text as "?" (crm#1869).
const CP437_UPPER_HALF =
  'ÇüéâäàåçêëèïîìÄÅ' +
  'ÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»' +
  '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧' +
  '╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩' +
  '≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ '

/** Unicode code point → CP437 byte, for the characters above 0x7F. */
const CP437 = new Map<number, number>(
  [...CP437_UPPER_HALF].map((char, index) => [char.codePointAt(0)!, 0x80 + index]),
)

export function encodeSIEToCP437(text: string): Uint8Array {
  const bytes: number[] = []
  for (const char of text) {
    const cp = char.codePointAt(0)!
    bytes.push(cp < 0x80 ? cp : (CP437.get(cp) ?? 0x3F))
  }
  return new Uint8Array(bytes)
}

export async function generateSIEExport(
  supabase: SupabaseClient,
  companyId: string,
  options: SIEExportOptions
): Promise<string> {
  return withSIEPeriodRead(supabase,companyId,'sie_export',() => generateSIEExportSnapshot(supabase,companyId,options))
}

async function generateSIEExportSnapshot(supabase: SupabaseClient,companyId: string,options: SIEExportOptions): Promise<string> {

  // Fetch fiscal period
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('id', options.fiscal_period_id)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  // Part of the year (chosen dates or series) is a transaction file, SIE 4I:
  // verifikat alone, which another bookkeeping program adds to a ledger of
  // its own. The format allows no balance record in it, and the year's #IB
  // and #UB could not be reached from some of its verifikat anyway.
  const selection = options.selection ?? null

  // The previous fiscal year for #RAR -1 (per SIE spec, both years should be
  // present) and its #IB -1 / #UB -1 / #RES -1 balances below: the year ending
  // the day before this one starts. A year across a gap is not year -1 (its
  // UB is not this year's IB), so the file then announces no previous year.
  const prevPeriod = selection
    ? null
    : await resolvePreviousFiscalPeriod<PriorPeriod>(supabase, companyId, period, 'id, period_start, period_end, opening_balance_entry_id')

  // Fetch all accounts
  const accounts = await fetchAllRows(({ from, to }) =>
    supabase
      .from('chart_of_accounts')
      .select('*')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .order('account_number')
      .range(from, to)
  )

  // Fetch all posted journal entries: paginated to avoid truncation.
  // The previous nested `select('*, lines:journal_entry_lines(*)')` hit
  // PostgREST's response-row ceiling on the embedded resource and silently
  // truncated large periods (~30 vouchers). Fetch entries and lines as two
  // separate paginated queries and stitch them together in memory, mirroring
  // journal-register.ts.
  //
  // exclude_year_end_closing drops the year-end entries the way the trial
  // balance's 'exclude-all-year-end' does (fetchYearEndEntryIds): every
  // source_type 'year_end' entry plus the storno and correction of a reversed
  // one, and a resultatavslut booked in a previous system or by hand.
  // Dropping the reversed bokslut alone kept its storno, so an undone bokslut
  // read as its own negation in #VER, #UB and #RES.
  const yearEndEntryIds = options.exclude_year_end_closing
    ? await fetchYearEndEntryIds(supabase, companyId, options.fiscal_period_id)
    : []
  const entries = await fetchAllRows<JournalEntry>(({ from, to }) => {
    let q = supabase
      .from('journal_entries')
      .select('*')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', options.fiscal_period_id)
      .in('status', ['posted', 'reversed'])

    if (options.exclude_year_end_closing) {
      q = excludeYearEndChain(q, yearEndEntryIds)
    }

    if (selection) {
      q = q.gte('entry_date', selection.from_date).lte('entry_date', selection.to_date)
      if (selection.voucher_series) q = q.in('voucher_series', selection.voucher_series)
    }

    // Stable TOTAL order: voucher_series + voucher_number is unique per
    // company+period, so fetchAllRows paging can't duplicate or skip a voucher
    // across the 1000-row boundary on large years (voucher_number alone is not
    // unique across series). dedupeBy is defense-in-depth: see fetch-all.ts.
    return q
      .order('voucher_series', { ascending: true })
      .order('voucher_number', { ascending: true })
      .range(from, to)
  }, { dedupeBy: (r) => r.id })

  // Fetch all lines for those entries by entry id, in chunks (see
  // lib/bookkeeping/entry-lines.ts for why the old journal_entries!inner
  // embed filter had to go). Reusing the entry list already fetched above
  // means the company/period/status (and year-end exclusion) constraints
  // carry over exactly; then group by journal_entry_id.
  const allLines = await fetchLinesByEntryIds<JournalEntryLine & { journal_entry_id: string }>(
    supabase,
    entries.map((e) => e.id),
    '*'
  )

  const linesByEntryId = new Map<string, JournalEntryLine[]>()
  for (const line of allLines) {
    const list = linesByEntryId.get(line.journal_entry_id)
    if (list) {
      list.push(line)
    } else {
      linesByEntryId.set(line.journal_entry_id, [line])
    }
  }

  for (const entry of entries) {
    entry.lines = linesByEntryId.get(entry.id) || []
  }

  // Fetch the dimension registry (#DIM/#UNDERDIM + #OBJEKT source).
  // Deliberately NO is_active filter: lines referencing archived codes still
  // serialize into #TRANS object lists, and Visma rejects files whose #TRANS
  // references an undeclared #OBJEKT (plan §5 latent bug #2: the legacy
  // cost_centers/projects read filtered is_active=true and dropped them).
  //
  // Paginated: PostgREST silently caps a read at 1000 rows and an SIE
  // history can mint thousands of object codes. The unpaginated read
  // declared every code past the cap with a synthesized name = code, a
  // placeholder in a file kept for seven years. Both orders are unique
  // (sie_dim_no per company, code per dimension), as fetchAllRows requires.
  const registryDimensions = await fetchAllRows<RegistryDimension>(({ from, to }) =>
    supabase
      .from('dimensions')
      .select('id, sie_dim_no, parent_sie_dim_no, name')
      .eq('company_id', companyId)
      .order('sie_dim_no', { ascending: true })
      .range(from, to)
  )

  const registryValues = await fetchAllRows<RegistryValue>(
    ({ from, to }) =>
      supabase
        .from('dimension_values')
        .select('dimension_id, code, name')
        .eq('company_id', companyId)
        .order('dimension_id', { ascending: true })
        .order('code', { ascending: true })
        .range(from, to),
    { dedupeBy: (v) => `${v.dimension_id}|${v.code}` }
  )

  const lines: string[] = []
  const now = new Date()

  // === Header ===
  lines.push('#FLAGGA 0')
  // #FORMAT is compulsory in every SIE type and PC8 is its only legal value.
  // Strict importers (e.g. Visma Spiris) reject files without it, and they
  // detect the actual byte encoding themselves, so it is emitted even when
  // the output is served as UTF-8.
  lines.push('#FORMAT PC8')
  lines.push('#SIETYP 4')
  const programName = sanitizeProgramName(options.program_name || getBranding().appName)
  lines.push(`#PROGRAM "${programName}" "1.0"`)
  lines.push(`#GEN ${formatSIEDate(now)}`)

  if (options.org_number) {
    // Spec format is nnnnnn-nnnn; company_settings may store it without the hyphen.
    lines.push(`#ORGNR ${formatOrgNumberDisplay(options.org_number)}`)
  }

  lines.push(`#FNAMN "${escapeQuotes(options.company_name)}"`)

  // === Fiscal year ===
  // #RAR 0 = current year, #RAR -1 = previous year (both should be present per spec)
  // Use date strings directly to avoid timezone conversion issues
  lines.push(`#RAR 0 ${dateStringToSIE(period.period_start)} ${dateStringToSIE(period.period_end)}`)

  if (prevPeriod) {
    lines.push(`#RAR -1 ${dateStringToSIE(prevPeriod.period_start)} ${dateStringToSIE(prevPeriod.period_end)}`)
  }

  // === Dimension definitions (#DIM / #UNDERDIM) + objects (#OBJEKT) ===
  lines.push(
    ...buildDimensionSection(registryDimensions, registryValues, allLines)
  )

  // === Chart of accounts ===
  for (const account of (accounts as BASAccount[]) || []) {
    lines.push(`#KONTO ${account.account_number} "${escapeQuotes(account.account_name)}"`)

    // #SRU records from chart_of_accounts.sru_code
    if (account.sru_code) {
      lines.push(`#SRU ${account.account_number} ${account.sru_code}`)
    }
  }

  // === Opening balances (IB) ===
  // Routes through getOpeningBalances() so we get the same fallback as trial
  // balance / balance sheet: when opening_balance_entry_id is NULL: which is
  // expected after continuation SIE imports (sie-import.ts skips creating an
  // IB entry once prior posted activity exists), the compute_prior_opening_
  // balances RPC derives IB from earlier journal lines instead of silently
  // emitting zero #IB records and producing wrong #UB values.
  const { balances: obBalances, obEntryId } = await getOpeningBalances(supabase, companyId, {
    period_start: period.period_start,
    opening_balance_entry_id: period.opening_balance_entry_id ?? null,
  })

  // Exclude the OB entry from VER/TRANS and from movement calculations to
  // prevent double-counting: it is already represented by the #IB records.
  // A selection leaves it out too: the receiving ledger has its own IB.
  const periodEntries = (entries as JournalEntry[])?.filter(e => e.id !== obEntryId) ?? []

  if (!selection) {
    lines.push(
      ...(await buildBalanceRecords(supabase, companyId, {
        period,
        prevPeriod,
        chart: (accounts as BASAccount[]) || [],
        obBalances,
        periodEntries,
      })),
    )
  }

  // === Journal entries (VER + TRANS) ===
  for (const entry of periodEntries) {
    const entryLines = (entry.lines as JournalEntryLine[]) || []
    const entryDate = dateStringToSIE(entry.entry_date)
    const series = entry.voucher_series || 'A'
    const description = escapeQuotes(entry.description)

    lines.push(`#VER "${series}" ${entry.voucher_number} ${entryDate} "${description}"`)
    lines.push('{')

    for (const line of entryLines) {
      const amount =
        line.debit_amount > 0
          ? line.debit_amount
          : -line.credit_amount

      const lineDesc = line.line_description
        ? ` "${escapeQuotes(line.line_description)}"`
        : ''

      // Build dimension object list for #TRANS from the jsonb map: the
      // single source of truth. The legacy cost_center/project columns are
      // derived mirrors of keys '1'/'6' and are no longer read here.
      const dimParts = lineDimensionEntries(line.dimensions).map(
        ([dimNo, code]) => `${dimNo} "${escapeQuotes(code)}"`
      )
      const objList = dimParts.length > 0 ? `{${dimParts.join(' ')}}` : '{}'

      lines.push(`\t#TRANS ${line.account_number} ${objList} ${formatAmount(amount)} ${entryDate}${lineDesc}`)
    }

    lines.push('}')
  }

  return lines.join('\r\n') + '\r\n'
}

type PriorPeriod = {
  id: string
  period_start: string
  period_end: string
  opening_balance_entry_id: string | null
}

/**
 * The complete file's balance items in SIE 4's record order: #IB, #UB and
 * #RES of the year, each with the previous year's.
 */
async function buildBalanceRecords(
  supabase: SupabaseClient,
  companyId: string,
  {
    period,
    prevPeriod,
    chart,
    obBalances,
    periodEntries,
  }: {
    period: { id: string; period_end: string }
    prevPeriod: PriorPeriod | null
    chart: BASAccount[]
    obBalances: Awaited<ReturnType<typeof getOpeningBalances>>['balances']
    periodEntries: JournalEntry[]
  },
): Promise<string[]> {
  const lines: string[] = []
  const openingBalancesByAccount = new Map<string, number>()
  for (const [accountNumber, { debit, credit }] of obBalances) {
    const amount = roundOre((Number(debit) || 0) - (Number(credit) || 0))
    if (amount === 0) continue
    lines.push(`#IB 0 ${accountNumber} ${formatAmount(amount)}`)
    openingBalancesByAccount.set(accountNumber, amount)
  }

  // The previous year's balances. #RAR -1 alone announces a year the file
  // then says nothing about, and importers (årsredovisning programs) read an
  // empty prior-year income statement and balance sheet from it.
  // exclude_year_end_closing never applies here: it shapes year 0 for a
  // receiver that closes that year itself, while year -1 is already closed and
  // its closing is part of #IB 0. See computePriorYearBalances for the rules.
  const priorYear = prevPeriod
    ? await computePriorYearBalances(supabase, companyId, prevPeriod, chart)
    : null
  if (priorYear) {
    for (const [accountNumber, amount] of priorYear.openingBalances) {
      lines.push(`#IB -1 ${accountNumber} ${formatAmount(amount)}`)
    }
  }

  // === Closing balances (UB for balance sheet, RES for income statement) ===
  // Written with the other balance items, before the verifications, which is
  // the record order SIE 4 prescribes (#IB, #UB, #RES, then #VER).
  // Movement balances from journal entries
  const movementBalances = calculateBalances(periodEntries)
  // #RES 0 is the year's result per account before the resultatavslut, the
  // same rule as #RES -1 (computePriorYearBalances) and the årsredovisning:
  // after the closing every result account reads 0 and a receiver got an
  // all-zero resultaträkning (crm#1727). #UB and #VER keep the closing.
  // Which verifikat that is, is netOfClosingEntries' to say, for both years.
  const resultClosingNet = await resultClosingNetOf(supabase, companyId, period, periodEntries)

  // Merge all accounts that have either IB or movements
  const allAccountNumbers = new Set([
    ...openingBalancesByAccount.keys(),
    ...movementBalances.keys(),
  ])

  const closingRecords: string[] = []
  const resultRecords: string[] = []
  for (const accountNumber of [...allAccountNumbers].sort()) {
    const accountClass = parseInt(accountNumber[0])
    const ib = openingBalancesByAccount.get(accountNumber) || 0
    const movement = movementBalances.get(accountNumber) || 0

    if (accountClass <= 2) {
      // Balance sheet: UB = IB + movements during period
      const ub = roundOre(ib + movement)
      closingRecords.push(`#UB 0 ${accountNumber} ${formatAmount(ub)}`)
    } else {
      // Income statement: RES = movements only (IB should be zero), less the
      // resultatavslut.
      const result = resultBeforeClosing(accountNumber, movement, resultClosingNet)
      resultRecords.push(`#RES 0 ${accountNumber} ${formatAmount(result)}`)
    }
  }

  const priorClosingRecords: string[] = []
  const priorResultRecords: string[] = []
  if (priorYear) {
    const priorAccountNumbers = new Set([
      ...priorYear.openingBalances.keys(),
      ...priorYear.movements.keys(),
    ])
    for (const accountNumber of [...priorAccountNumbers].sort()) {
      const accountClass = parseInt(accountNumber[0])
      if (accountClass <= 2) {
        const ib = priorYear.openingBalances.get(accountNumber) || 0
        const movement = priorYear.movements.get(accountNumber) || 0
        priorClosingRecords.push(`#UB -1 ${accountNumber} ${formatAmount(roundOre(ib + movement))}`)
      } else {
        const result = priorYear.resultMovements.get(accountNumber) || 0
        priorResultRecords.push(`#RES -1 ${accountNumber} ${formatAmount(result)}`)
      }
    }
  }

  lines.push(...closingRecords, ...priorClosingRecords, ...resultRecords, ...priorResultRecords)

  return lines
}

/**
 * The previous fiscal year's balances for #IB -1 / #UB -1 / #RES -1.
 *
 * - openingBalances: non-zero IB per account, from getOpeningBalances (the
 *   year's IB entry, or the compute_prior_opening_balances fallback), as for
 *   year 0 and in the same order: the IB entry's line order.
 * - movements: the 'include' trial balance's period activity, which is every
 *   posted or reversed entry of the year except its IB entry, closing
 *   included. #UB -1 = IB + these, which is exactly what the next year opened
 *   from, so #UB -1 equals #IB 0 when the years are continuous. A year left
 *   unclosed is the exception: #IB 0 carries its result on the closing
 *   account (2099), as a source system's own export does.
 * - resultMovements: the same without the resultatavslut that closes the
 *   result accounts (netOfClosingEntries, the rule #RES 0 reads too), among
 *   the entries of result_closing_entry_ids (the linked closing_entry_id plus
 *   any closing booked by hand or in a previous system). Depreciation, tax
 *   and appropriations (also source_type 'year_end') stay in, and a closed
 *   year's #RES -1 is not zeroed by the transfer to 2099. It is the trial
 *   balance less the resultatavslut's own lines, not an 'exclude-final'
 *   balance: that one refuses a closed year without the closing link, which
 *   this export has always written, and it drops a result booked through
 *   8999, which #RES keeps.
 *
 * Only the IB entry and the resultatavslut are read line by line; the year's
 * other vouchers arrive as one sum per account.
 */
async function computePriorYearBalances(
  supabase: SupabaseClient,
  companyId: string,
  prevPeriod: { id: string; period_start: string; opening_balance_entry_id: string | null },
  chart: BASAccount[],
): Promise<{
  openingBalances: Map<string, number>
  movements: Map<string, number>
  resultMovements: Map<string, number>
}> {
  const [{ balances }, { rows }, closing] = await Promise.all([
    getOpeningBalances(supabase, companyId, {
      period_start: prevPeriod.period_start,
      opening_balance_entry_id: prevPeriod.opening_balance_entry_id ?? null,
    }),
    // The #KONTO chart already read: it only labels the rows, and these
    // records read nothing but account numbers and amounts (an inactive
    // account's row is labelled "Konto nnnn", never written).
    generateTrialBalance(supabase, companyId, prevPeriod.id, { closingEntry: 'include', chart }),
    resultClosingMovements(supabase, companyId, prevPeriod),
  ])
  const openingBalances = new Map<string, number>()
  for (const [accountNumber, { debit, credit }] of balances) {
    const amount = roundOre((Number(debit) || 0) - (Number(credit) || 0))
    if (amount === 0) continue
    openingBalances.set(accountNumber, amount)
  }

  const movements = new Map<string, number>()
  const resultMovements = new Map<string, number>()
  for (const row of rows) {
    // An account with no activity in the year carries only its IB.
    if (row.period_debit === 0 && row.period_credit === 0) continue
    const movement = roundOre(row.period_debit - row.period_credit)
    movements.set(row.account_number, movement)
    resultMovements.set(row.account_number, resultBeforeClosing(row.account_number, movement, closing))
  }

  return { openingBalances, movements, resultMovements }
}

type ClosingLine = Pick<JournalEntryLine, 'account_number' | 'debit_amount' | 'credit_amount'>

/**
 * Net (debit - credit) per account of the resultatavslut #RES is read before,
 * the one rule for #RES 0 and #RES -1. `closingEntries` holds the lines of
 * each entry of result_closing_entry_ids, one array per verifikat.
 *
 * Only a verifikat that closes result accounts counts: one that books a
 * result account outside årets resultat (8990-8999). A verifikat that books
 * nothing but 899x against the equity account (Dr 8999 / Cr 2099 for a
 * profit) is the year's result booked the BAS way, which is how a previous
 * system closes a year. It zeroes no account: 899x carries the booked result,
 * and that is the balance a receiver reads from #RES. Taken out, 8999 was
 * written as 0.00 while #UB held the result on 2099, so the year's #RES no
 * longer summed to zero and a bokslut program read the result as not booked
 * (crm#1869). year_end_chain_entry_ids draws the same line for the
 * operational resultaträkning.
 */
function netOfClosingEntries(closingEntries: ReadonlyArray<ReadonlyArray<ClosingLine>>): Map<string, number> {
  const net = new Map<string, number>()
  for (const lines of closingEntries) {
    const closesResultAccounts = lines.some(
      (line) => isResultatkonto(line.account_number) && !isAretsResultatAccount(line.account_number),
    )
    if (!closesResultAccounts) continue
    for (const line of lines) {
      const amount = (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)
      net.set(line.account_number, roundOre((net.get(line.account_number) ?? 0) + amount))
    }
  }
  return net
}

/** #RES of one result account: the year's movement less the resultatavslut (netOfClosingEntries). */
function resultBeforeClosing(accountNumber: string, movement: number, closingNet: Map<string, number>): number {
  return roundOre(movement - (closingNet.get(accountNumber) ?? 0))
}

/** The year's resultatavslut (result_closing_entry_ids): posted only, so an undone one nets with its storno. */
async function fetchResultClosingEntryIds(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<string[]> {
  const { data: closingIds, error: closingIdsError } = await supabase.rpc('result_closing_entry_ids', {
    p_company_id: companyId,
    p_fiscal_period_id: fiscalPeriodId,
  })
  if (closingIdsError) throw new Error(closingIdsError.message)
  return Array.isArray(closingIds) ? (closingIds as string[]) : []
}

/**
 * Net (debit - credit) per account of the export year's resultatavslut among
 * the entries the file writes. A resultatavslut is dated on a day a closing can
 * be (isResultClosingDay; Accounted's own is on the year's last day), so a year
 * without a posted entry on such a day has none and the lookup is skipped. With
 * exclude_year_end_closing the closing is not among the entries: nothing to
 * subtract.
 */
async function resultClosingNetOf(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_end: string },
  entries: JournalEntry[],
): Promise<Map<string, number>> {
  if (!entries.some((e) => e.status === 'posted' && isResultClosingDay(e.entry_date, period.period_end))) return new Map()
  const ids = new Set(await fetchResultClosingEntryIds(supabase, companyId, period.id))
  return netOfClosingEntries(entries.filter((e) => ids.has(e.id)).map((e) => (e.lines as JournalEntryLine[]) || []))
}

/**
 * Net (debit - credit) per account of the previous year's resultatavslut: the
 * entries of result_closing_entry_ids among those the 'include' trial balance
 * sums (the year's posted and reversed entries except its IB entry), read by
 * the same netOfClosingEntries as the export year's.
 */
async function resultClosingMovements(
  supabase: SupabaseClient,
  companyId: string,
  prevPeriod: { id: string; opening_balance_entry_id: string | null },
): Promise<Map<string, number>> {
  const ids = (await fetchResultClosingEntryIds(supabase, companyId, prevPeriod.id)).filter(
    (id) => id !== prevPeriod.opening_balance_entry_id,
  )
  if (ids.length === 0) return new Map()
  // journal_entry_id comes with every line (fetchEntryLines adds it): the
  // lines are kept per verifikat, since netOfClosingEntries judges each one.
  const lines = await fetchEntryLines<ClosingLine & { journal_entry_id: string }>({
    supabase,
    lineColumns: 'account_number, debit_amount, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q
        .eq('company_id', companyId)
        .eq('fiscal_period_id', prevPeriod.id)
        .in('status', ['posted', 'reversed'])
        .in('id', ids),
    attachEntriesAs: null,
  })
  const linesByEntry = new Map<string, ClosingLine[]>()
  for (const line of lines) {
    const list = linesByEntry.get(line.journal_entry_id)
    if (list) list.push(line)
    else linesByEntry.set(line.journal_entry_id, [line])
  }
  return netOfClosingEntries([...linesByEntry.values()])
}

/**
 * Format a Date object for SIE: YYYYMMDD
 */
function formatSIEDate(date: Date): string {
  return todayIsoStockholm(date).replace(/-/g, '')
}

/**
 * Convert a "YYYY-MM-DD" date string to SIE format "YYYYMMDD"
 * without going through Date object (avoids timezone issues)
 */
function dateStringToSIE(dateStr: string): string {
  return dateStr.replace(/-/g, '')
}

/**
 * Format amount for SIE (no thousands separator, . as decimal)
 */
function formatAmount(amount: number): string {
  const rounded = roundOre(amount)
  return rounded.toFixed(2)
}

/**
 * Escape double quotes in SIE strings.
 *
 * Quotes only. A literal backslash is deliberately NOT doubled, and it must stay
 * that way. SIE 4B defines the backslash purely as a marker placed before a
 * quotation mark and defines no `\\` sequence at all: "Quotation marks in export
 * fields are to be preceded by a backslash (ASCII 92)", and for the checksum,
 * "Quotation marks within fields are marked with a 'backslash'. However, only
 * the quotation marks are to be included in the calculation of the control
 * total" -- the marker is excluded from #KSUMMA, which is only coherent if it is
 * not itself data.
 *
 * Emitting `\\` for a literal backslash would invent a sequence the format does
 * not define, land as a doubled backslash in every reader that implements the
 * spec's single rule (Fortnox, Visma, BL), and skew #KSUMMA. That corrupts a
 * file kept under BFL 7-year retention.
 *
 * Round-tripping is already correct: `a\"b` exports as `a\\"b`, and the parser's
 * /\\"/g rule (lib/import/sie-parser.ts) recovers `a\"b`.
 *
 * CodeQL flags this as js/incomplete-sanitization; it is a false positive here,
 * because the rule assumes a grammar in which backslash escapes itself.
 */
// SIE is one record per line: a line break inside a quoted text would end
// the record early and orphan the rest, so it is collapsed to a space.
// Backslash is the escape character (`\"` is a literal quote), so a literal
// backslash is written as `\\`; the parser in lib/import/sie-parser.ts
// unescapes both.
function escapeQuotes(str: string): string {
  return str.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

// ── Dimensions (#DIM / #UNDERDIM / #OBJEKT) ─────────────────────────────────

interface RegistryDimension {
  id: string
  sie_dim_no: number
  parent_sie_dim_no: number | null
  name: string
}

interface RegistryValue {
  dimension_id: string
  code: string
  name: string
}

/**
 * SIE reserved dimension numbers. Used to synthesize a #DIM declaration for
 * dimension numbers referenced by exported lines but absent from the registry:
 * free-text writers can still mint arbitrary numbers until the write-path
 * PR lands, and an undeclared dimension would make importers reject the file.
 * Dim 2 (kostnadsbärare) is a reserved sub-dimension of 1 → #UNDERDIM.
 */
export const SIE_RESERVED_DIMENSIONS: Record<number, { name: string; parent?: number }> = {
  1: { name: 'Kostnadsställe' },
  2: { name: 'Kostnadsbärare', parent: 1 },
  6: { name: 'Projekt' },
  7: { name: 'Anställd' },
  8: { name: 'Kund' },
  9: { name: 'Leverantör' },
  10: { name: 'Faktura' },
}

/**
 * Normalize a line's jsonb dimensions map ({"1":"KS01","6":"P001"}) into
 * [dimNo, code] entries sorted by numeric dimension number. Defensive on
 * shape: non-numeric keys and blank codes are skipped, and duplicate keys
 * ('01' vs '1') collapse onto the canonical number with last-write-wins:
 * mirroring normalizeLineDimensions in lib/bookkeeping/dimension-resolver.ts.
 */
function lineDimensionEntries(dimensions: unknown): Array<[number, string]> {
  if (!dimensions || typeof dimensions !== 'object' || Array.isArray(dimensions)) {
    return []
  }
  const byDimNo = new Map<number, string>()
  for (const [key, value] of Object.entries(dimensions as Record<string, unknown>)) {
    if (!/^\d+$/.test(key)) continue
    const dimNo = Number(key)
    if (dimNo < 1) continue
    const code = typeof value === 'string' ? value.trim() : ''
    if (!code) continue
    byDimNo.set(dimNo, code)
  }
  return [...byDimNo.entries()].sort((a, b) => a[0] - b[0])
}

/**
 * Build the #DIM/#UNDERDIM + #OBJEKT section from the dimension registry and
 * the exported journal lines.
 *
 * Completeness guarantee: every (dimNo, code) pair referenced by any exported
 * line gets an #OBJEKT record: registry rows contribute their name, orphan
 * codes (no registry row) synthesize name = code, and dimension numbers with
 * no registry row synthesize a #DIM from the SIE reserved-number seed. A file
 * whose #TRANS references an undeclared object is rejected by Visma et al.
 *
 * Silence guarantee: registry dimensions with no values and no line
 * references (e.g. lazily seeded system dims 1/6 that were never used) emit
 * nothing, so companies that never touch dimensions keep dimension-free files.
 */
function buildDimensionSection(
  registryDimensions: RegistryDimension[],
  registryValues: RegistryValue[],
  journalLines: JournalEntryLine[]
): string[] {
  // Defence in depth: a value row whose dimension_id doesn't resolve in
  // dimNoById is skipped by construction (the `continue` below). Both fetches
  // are scoped to the same company_id (query filter + RLS), so every
  // dimension_id in registryValues should resolve; a miss can only mean the
  // dimension row vanished mid-export: skipping just omits its #OBJEKT,
  // never leaks a foreign company's data into the file.
  const dimsByNo = new Map<number, RegistryDimension>()
  const dimNoById = new Map<string, number>()
  for (const dim of registryDimensions) {
    dimsByNo.set(dim.sie_dim_no, dim)
    dimNoById.set(dim.id, dim.sie_dim_no)
  }

  // Registry values grouped by dimension number: dimNo → (code → name)
  const valuesByDimNo = new Map<number, Map<string, string>>()
  for (const value of registryValues) {
    const dimNo = dimNoById.get(value.dimension_id)
    if (dimNo === undefined) continue
    let codeMap = valuesByDimNo.get(dimNo)
    if (!codeMap) {
      codeMap = new Map()
      valuesByDimNo.set(dimNo, codeMap)
    }
    if (!codeMap.has(value.code)) codeMap.set(value.code, value.name)
  }

  // (dimNo, code) pairs referenced by exported lines
  const referencedByDimNo = new Map<number, Set<string>>()
  for (const line of journalLines) {
    for (const [dimNo, code] of lineDimensionEntries(line.dimensions)) {
      let codes = referencedByDimNo.get(dimNo)
      if (!codes) {
        codes = new Set()
        referencedByDimNo.set(dimNo, codes)
      }
      codes.add(code)
    }
  }

  const emitDimNos = new Set<number>([
    ...valuesByDimNo.keys(),
    ...referencedByDimNo.keys(),
  ])

  const declarationFor = (dimNo: number): { name: string; parent: number | null } => {
    const dim = dimsByNo.get(dimNo)
    if (dim) return { name: dim.name, parent: dim.parent_sie_dim_no ?? null }
    const reserved = SIE_RESERVED_DIMENSIONS[dimNo]
    return { name: reserved?.name ?? `Dimension ${dimNo}`, parent: reserved?.parent ?? null }
  }

  // An #UNDERDIM must not reference an undeclared parent: pull parents into
  // the emit set transitively (the has-guard also breaks registry cycles).
  const pending = [...emitDimNos]
  while (pending.length > 0) {
    const { parent } = declarationFor(pending.pop()!)
    if (parent !== null && !emitDimNos.has(parent)) {
      emitDimNos.add(parent)
      pending.push(parent)
    }
  }

  const sortedDimNos = [...emitDimNos].sort((a, b) => a - b)
  const out: string[] = []

  // Synthesized placeholders collected for the operator warning below:
  // #DIM "Dimension n" fallbacks and #OBJEKT rows with name = code.
  const synthesizedDimNos: number[] = []
  const orphanObjects: Array<{ dimNo: number; code: string }> = []

  // Two passes: every root #DIM first (sorted by sie_dim_no), then every
  // #UNDERDIM (sorted by sie_dim_no). SIE4 requires a parent to be declared
  // before any #UNDERDIM referencing it, and a child may carry a LOWER
  // number than its parent, so a single numeric sort is not enough.
  for (const dimNo of sortedDimNos) {
    const { name, parent } = declarationFor(dimNo)
    if (parent !== null) continue
    if (!dimsByNo.has(dimNo) && !SIE_RESERVED_DIMENSIONS[dimNo]) {
      synthesizedDimNos.push(dimNo)
    }
    out.push(`#DIM ${dimNo} "${escapeQuotes(name)}"`)
  }

  // "Dimension n" fallbacks never carry a parent (declarationFor only
  // assigns parents from the registry or the reserved seed), so #UNDERDIM
  // lines are never synthesized placeholders.
  for (const dimNo of sortedDimNos) {
    const { name, parent } = declarationFor(dimNo)
    if (parent === null) continue
    out.push(`#UNDERDIM ${dimNo} "${escapeQuotes(name)}" ${parent}`)
  }

  for (const dimNo of sortedDimNos) {
    const registry = valuesByDimNo.get(dimNo) ?? new Map<string, string>()
    const codes = new Set<string>([
      ...registry.keys(),
      ...(referencedByDimNo.get(dimNo) ?? []),
    ])
    for (const code of [...codes].sort((a, b) => a.localeCompare(b, 'sv'))) {
      const registryName = registry.get(code)
      if (registryName === undefined) {
        orphanObjects.push({ dimNo, code })
      }
      out.push(
        `#OBJEKT ${dimNo} "${escapeQuotes(code)}" "${escapeQuotes(registryName ?? code)}"`
      )
    }
  }

  // Operators must know the file contains synthesized placeholder names
  // (BFNAR 2013:2 behandlingshistorik): one structured warning listing the
  // pairs; silent when the registry covered everything.
  if (orphanObjects.length > 0 || synthesizedDimNos.length > 0) {
    log.warn('SIE export synthesized placeholder dimension declarations', {
      orphanObjects,
      synthesizedDimNos,
    })
  }

  return out
}

/**
 * Calculate net balances per account from journal entries
 */
function calculateBalances(
  entries: JournalEntry[]
): Map<string, number> {
  const balances = new Map<string, number>()

  for (const entry of entries || []) {
    const lines = (entry.lines as JournalEntryLine[]) || []
    for (const line of lines) {
      const current = balances.get(line.account_number) || 0
      const netAmount = (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)
      balances.set(line.account_number, roundOre(current + netAmount))
    }
  }

  return balances
}
