/**
 * A service from a seller abroad, with 0 % tax and "Tax to be paid on reverse
 * charge basis" on the invoice, got its omvänd moms only where the Inkorg's
 * one click booked it. The editors a person books the same invoice in (unpaid
 * under kontantmetoden, the package off, no bank row, paid privately or from
 * an account with no bank feed) opened with the cost and the payment alone,
 * so the VAT the buyer owes was left out of the verifikat. The judge here is
 * the one click: for the same invoice every editor opens with its lines.
 * Components are not rendered in this suite (vitest runs in `node`), so the
 * wiring is pinned on the component source.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  applyCostAccountSuggestion,
  buildBookDirectPrefillLines,
  reconcileBookDirectLines,
  toBookDirectPayloadLine,
  withExplicitAccountEdit,
  type BookDirectFormLine,
} from '@/lib/bookkeeping/book-direct-prefill'
import {
  groupVoucherLinesWithVatCodes,
  vatCodeAfterAccountChange,
  vatCodeConflictAccounts,
  vatCodeRuleForAccount,
  withPurchaseVatCode,
  type PurchaseVatCodeLine,
  type VoucherVatCodeLine,
} from '@/lib/bookkeeping/voucher-line-vat-code'
import { domesticVatStates, pickDomesticVat } from '@/lib/bookkeeping/voucher-line-domestic-vat'
import { ownerPaidLines } from '@/lib/inkorg/owner-paid'
import { reading } from '@/lib/inkorg/__tests__/fixtures'
import { planOneClick, type OneClickInput } from '@/lib/operations/inkorg-one-click'
import { getBoxForAccount } from '@/lib/vat/moms-box-mapping'
import { foreignSellerOfUnderlag, foreignSellerVatFinding } from '@/lib/vat/voucher-foreign-seller-warning'
import { planEditorLines, planVatCode } from '../plan-vat-code'

const IRELAND = { name: 'OpenAI Ireland Limited', address: '117-126 Sheriff Street Upper, Dublin 1, D01 YC43, Ireland' }
const USA = { name: 'OpenAI, LLC', address: '1455 3rd Street, San Francisco, CA 94158, United States' }

/** A ChatGPT invoice: 133.08 in all, 0 % tax. */
const invoiceFrom = (supplier: typeof IRELAND, currency = 'SEK') =>
  reading({
    documentKind: 'supplier_invoice',
    supplier,
    invoice: { invoiceNumber: 'A1B2C3-0004', invoiceDate: '2026-10-29', dueDate: '2026-10-29', currency },
    totals: { subtotal: 133.08, vatAmount: 0, total: 133.08 },
  })

type Reading = ReturnType<typeof invoiceFrom>

/** The plan of an unpaid invoice under kontantmetoden, which one click does not book; with a bank row, the one it does. */
function planOf(doc: Reading, bankSek: number | null = null) {
  const input: OneClickInput = {
    kind: 'supplier_invoice',
    reading: doc,
    paidByReceipt: false,
    receiptDate: null,
    bank: bankSek === null ? null : { transactionId: 'tx-1', date: '2026-10-30', amountSek: -bankSek, settlementAccount: '1930', source: 'proposal' },
    company: { vatRegistered: true, cashMethod: true, supplierInvoices: true },
    category: 'expense.software.saas',
    supplier: null,
    counterpartyAccount: null,
    sellerRegionAnswer: null,
    invoiceRate: null,
  }
  return planOneClick(input)
}

type Posted = { account_number: string; debit_amount: number; credit_amount: number }

const byAccount = (lines: readonly Posted[]) =>
  lines
    .map((l) => [l.account_number, l.debit_amount, l.credit_amount] as const)
    .sort((a, b) => a[0].localeCompare(b[0]))

/** What the editor posts: every row with the lines its momskod books. */
function posted(lines: readonly VoucherVatCodeLine[]): Posted[] {
  return groupVoucherLinesWithVatCodes(lines, () => undefined)
    .flatMap((group) => [group.line, ...group.generated])
    .map((l) => toBookDirectPayloadLine(l))
}

/** The rows the verifikat form opens with (EditKonteringDialog): the amounts as its input strings. */
const formRows = (lines: ReadonlyArray<Posted & { role?: 'cost' }>): PurchaseVatCodeLine[] =>
  lines.map((l) => ({
    account_number: l.account_number,
    debit_amount: l.debit_amount ? String(l.debit_amount) : '',
    credit_amount: l.credit_amount ? String(l.credit_amount) : '',
    ...(l.role ? { role: l.role } : {}),
  }))

const basBox = (account: string) => {
  const box = getBoxForAccount(account)
  return box ? String(box) : null
}

const verdict = (doc: Reading, lines: readonly Posted[]) => {
  const seller = foreignSellerOfUnderlag([doc])
  return seller && foreignSellerVatFinding(lines as Parameters<typeof foreignSellerVatFinding>[0], seller, basBox)
}

describe.each([
  ['Ireland', IRELAND, '4535'],
  ['the USA', USA, '4531'],
])('a ChatGPT invoice from %s booked by hand', (_where, supplier, basis) => {
  const doc = invoiceFrom(supplier)
  const code = planVatCode(planOf(doc))
  const oneClick = planOf(doc, 133.08)

  it('one click books its omvänd moms once the bank row is there (the judge)', () => {
    expect([oneClick.form, oneClick.ask]).toEqual(['direct', null])
    expect(byAccount(oneClick.lines)).toEqual([
      ['1930', 0, 133.08],
      ['2614', 0, 33.27],
      ['2645', 33.27, 0],
      [basis, 133.08, 0],
      ['4598', 0, 133.08],
      ['5420', 133.08, 0],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
  })

  it('"Bokför direkt" posts the same lines, and the foreign-seller check has nothing to say', () => {
    const prefill = applyCostAccountSuggestion(buildBookDirectPrefillLines(doc, null, '1930', { vatRegistered: true }), '5420')
    const lines = posted(withPurchaseVatCode(prefill, code))
    expect(byAccount(lines)).toEqual(byAccount(oneClick.lines))
    expect(verdict(doc, lines)).toBeNull()
    // Without the momskod, what the editor opened with before:
    expect(verdict(doc, posted(prefill))?.kind).toBe('no_reverse_charge')
  })

  it.each(['2018', '2893', '2890'])('paid from %s: the same lines against that account', (paidFrom) => {
    const lines = posted(withPurchaseVatCode(formRows(ownerPaidLines(doc, paidFrom, true, '5420')), code))
    expect(byAccount(lines)).toEqual(
      byAccount(oneClick.lines.map((l) => (l.account_number === '1930' ? { ...l, account_number: paidFrom } : l))),
    )
    expect(verdict(doc, lines)).toBeNull()
  })

  it('a cost on the account that reports the box itself is not declared twice', () => {
    const prefill = applyCostAccountSuggestion(buildBookDirectPrefillLines(doc, null, '1930'), basis)
    expect(byAccount(posted(withPurchaseVatCode(prefill, code)))).toEqual([
      ['1930', 0, 133.08],
      ['2614', 0, 33.27],
      ['2645', 33.27, 0],
      [basis, 133.08, 0],
    ])
  })
})

describe('"Bokför direkt": the momskod follows the cost row', () => {
  const doc = invoiceFrom(USA, 'USD')
  const code = planVatCode(planOf(doc))
  const open = applyCostAccountSuggestion(buildBookDirectPrefillLines(doc, null, '1930'), '5420')
  const costOf = (lines: readonly BookDirectFormLine[]) => lines.find((l) => l.role === 'cost')!
  const commit = (line: BookDirectFormLine, account: string) =>
    withExplicitAccountEdit(line, { account_number: account }, vatCodeRuleForAccount(account, undefined))

  it('an invoice in dollars: nothing until the kronor are known, then on the bank row\'s kronor', () => {
    expect(posted(withPurchaseVatCode(open, code)).every((l) => !l.debit_amount && !l.credit_amount)).toBe(true)
    const withBank = reconcileBookDirectLines(open, buildBookDirectPrefillLines(doc, -1254.4, '1930'))
    expect(byAccount(posted(withPurchaseVatCode(withBank, code)))).toEqual(byAccount(planOf(doc, 1254.4).lines))
  })

  it('"Ingen momskod" stays off when a bank row is picked and when the cost moves to another cost account', () => {
    const off = open.map((l) => (l.role === 'cost' ? { ...l, vat_code: null } : l))
    const withBank = reconcileBookDirectLines(off, buildBookDirectPrefillLines(doc, -1254.4, '1930'))
    const moved = withBank.map((l) => (l.role === 'cost' ? commit(l, '6540') : l))
    expect(costOf(moved).vat_code).toBeNull()
    expect(byAccount(posted(withPurchaseVatCode(moved, code)))).toEqual([
      ['1930', 0, 1254.4],
      ['6540', 1254.4, 0],
    ])
  })

  it('a momskod the person chose wins over the purchase\'s, and a wrong account on the way does not lose it', () => {
    const chosen = { ...costOf(open), vat_code: { kind: 'eu_goods', rate: 0.25 } as const }
    expect(costOf(withPurchaseVatCode([chosen], code)).vat_code).toEqual({ kind: 'eu_goods', rate: 0.25 })
    for (const detour of ['4515', '1930', '7691']) {
      expect(commit(commit(chosen, detour), '5410').vat_code).toEqual({ kind: 'eu_goods', rate: 0.25 })
    }
  })

  it('"Ingen momskod" is dropped on an account with a box of its own, which would declare the base without its moms', () => {
    const off = { ...costOf(open), vat_code: null }
    expect(commit(off, '4531')).not.toHaveProperty('vat_code')
    expect(commit(commit(off, '1930'), '5420').vat_code).toBeNull()
    // Chosen on that account, and the same account committed again: the choice stands.
    const onBasis = { ...commit(costOf(open), '4531'), vat_code: null }
    expect(commit(onBasis, '4531').vat_code).toBeNull()
  })

  it('a cost split on two accounts is declared whole; a bank fee beside it is not', () => {
    const typed = (account_number: string, debit_amount: string): BookDirectFormLine => ({ account_number, debit_amount, credit_amount: '' })
    const euDoc = invoiceFrom(IRELAND)
    const euCode = planVatCode(planOf(euDoc))
    const prefill = applyCostAccountSuggestion(buildBookDirectPrefillLines(euDoc, null, '1930'), '5420')
    const split = [...prefill.map((l) => (l.role === 'cost' ? { ...l, debit_amount: '100' } : l)), typed('6540', '28.08'), typed('6570', '5')]
    const lines = posted(withPurchaseVatCode(split, euCode))
    const sum = (account: string, side: 'debit_amount' | 'credit_amount') =>
      Math.round(lines.filter((l) => l.account_number === account).reduce((total, l) => total + l[side], 0) * 100) / 100
    expect([sum('4535', 'debit_amount'), sum('4598', 'credit_amount')]).toEqual([128.08, 128.08])
    expect([sum('2645', 'debit_amount'), sum('2614', 'credit_amount')]).toEqual([32.02, 32.02])
  })

  it.each(['1710', '1250', '7691'])('a part of the purchase typed on %s takes none, so the rest is not declared alone and the check asks', (account) => {
    const euDoc = invoiceFrom(IRELAND)
    const euCode = planVatCode(planOf(euDoc))
    const cost = applyCostAccountSuggestion(buildBookDirectPrefillLines(euDoc, null, '1930'), '5420')
      .map((l) => (l.role === 'cost' ? { ...l, debit_amount: '33.08' } : l))
    const part = (debit_amount: string): BookDirectFormLine => ({ account_number: account, debit_amount, credit_amount: '' })
    const lines = posted(withPurchaseVatCode([...cost, part('100')], euCode))
    expect(lines).toHaveLength(3)
    expect(verdict(euDoc, lines)?.kind).toBe('no_reverse_charge')
    // Not before the row has an amount, and the person's own choice on the cost stands.
    expect(withPurchaseVatCode([...cost, part('')], euCode)[0].vat_code).toEqual(euCode!.code)
    const chosen = cost.map((l) => (l.role === 'cost' ? { ...l, vat_code: euCode!.code } : l))
    expect(withPurchaseVatCode([...chosen, part('100')], euCode)[0].vat_code).toEqual(euCode!.code)
  })

  it('the row typed beside the cost follows the momskod the person chose on the cost', () => {
    const beside: BookDirectFormLine = { account_number: '6540', debit_amount: '50', credit_amount: '' }
    for (const chosen of [code!.code, { kind: 'eu_services', rate: 0.12 } as const]) {
      const rows = [...open.map((l) => (l.role === 'cost' ? { ...l, vat_code: chosen } : l)), beside]
      expect(withPurchaseVatCode(rows, code).at(-1)?.vat_code).toEqual(chosen)
    }
  })

  it.each(['1710', '5410', ''])('a cost row on "%s" takes none, so the rest is not declared alone and the check asks', (account) => {
    const euDoc = invoiceFrom(IRELAND)
    const euCode = planVatCode(planOf(euDoc))
    const rows = [
      ...buildBookDirectPrefillLines(euDoc, null, '1930').map((l) => (l.role === 'cost' ? { ...commit(l, account), debit_amount: '100' } : l)),
      { account_number: '5420', debit_amount: '33.08', credit_amount: '' },
    ]
    const lines = posted(withPurchaseVatCode(rows, euCode))
    expect(lines).toHaveLength(3)
    expect(verdict(euDoc, lines)?.kind).toBe('no_reverse_charge')
  })

  it('the row typed beside the cost follows no proposal the person has settled on the cost', () => {
    const beside: BookDirectFormLine = { account_number: '6540', debit_amount: '50', credit_amount: '' }
    const off = open.map((l) => (l.role === 'cost' ? { ...l, vat_code: null } : l))
    expect(withPurchaseVatCode([...off, beside], code).at(-1)).toEqual(beside)
    const ownChoice = { ...beside, vat_code: null }
    expect(withPurchaseVatCode([...open, ownChoice], code).at(-1)).toEqual(ownChoice)
    // Typed by hand on the basis account, its offset and the moms: no momskod of the purchase on those.
    for (const account_number of ['4531', '4598', '2645']) {
      expect(withPurchaseVatCode([...open, { ...beside, account_number }], code).at(-1)).not.toHaveProperty('vat_code')
    }
  })

  it('a cost on 4535 with the moms typed by hand beside it is left to the person; on an ordinary cost account it still stops', () => {
    const euDoc = invoiceFrom(IRELAND)
    const euCode = planVatCode(planOf(euDoc))
    const typed = (account_number: string, debit_amount: string, credit_amount: string): BookDirectFormLine => ({ account_number, debit_amount, credit_amount })
    const opened = (account: string) => [
      ...applyCostAccountSuggestion(buildBookDirectPrefillLines(euDoc, null, '1930'), account),
      typed('2645', '33.27', ''),
      typed('2614', '', '33.27'),
    ]
    const groupsOf = (account: string) => groupVoucherLinesWithVatCodes(withPurchaseVatCode(opened(account), euCode), () => undefined)
    expect(vatCodeConflictAccounts(groupsOf('4535'))).toEqual([])
    expect(byAccount(posted(withPurchaseVatCode(opened('4535'), euCode)))).toEqual([
      ['1930', 0, 133.08],
      ['2614', 0, 33.27],
      ['2645', 33.27, 0],
      ['4535', 133.08, 0],
    ])
    // Without its basis the typed pair leaves ruta 21 empty there, so it is not waved through.
    expect(vatCodeConflictAccounts(groupsOf('5420'))).toEqual(['2614', '2645'])
  })

  it.each(['5831', '5410', '4010', '6570'])('a cost the person moves to %s carries no omvänd moms for a service, and the check asks again', (account) => {
    const euDoc = invoiceFrom(IRELAND)
    const euCode = planVatCode(planOf(euDoc))
    const prefill = applyCostAccountSuggestion(buildBookDirectPrefillLines(euDoc, null, '1930'), '5420')
    const moved = prefill.map((l) => (l.role === 'cost' ? commit(l, account) : l))
    const lines = posted(withPurchaseVatCode(moved, euCode))
    expect(byAccount(lines)).toEqual([
      ['1930', 0, 133.08],
      [account, 133.08, 0],
    ])
    expect(verdict(euDoc, lines)?.kind).toBe('no_reverse_charge')
    // Back on an account for services, it is there again.
    expect(byAccount(posted(withPurchaseVatCode(moved.map((l) => (l.role === 'cost' ? commit(l, '5420') : l)), euCode)))).toEqual(byAccount(planOf(euDoc, 133.08).lines))
  })

  describe('the verifikat form, opened with the cost row alone', () => {
    const euDoc = invoiceFrom(IRELAND)
    const euCode = planVatCode(planOf(euDoc))
    const opened = formRows(ownerPaidLines(euDoc, '2018', true))
    /** The form's own account edit: the momskod is decided again, then the purchase's is laid on. */
    const pick = (account: string) =>
      opened.map((l) =>
        l.role === 'cost'
          ? { ...l, account_number: account, vat_code: vatCodeAfterAccountChange(l.vat_code, vatCodeRuleForAccount(account, undefined)) }
          : l,
      )

    it('a row whose account is still empty gets it when the account is picked', () => {
      expect(opened[0]).toMatchObject({ account_number: '', role: 'cost' })
      expect(withPurchaseVatCode(opened, euCode)).toEqual(opened)
      expect(verdict(euDoc, posted(withPurchaseVatCode(pick('5420'), euCode)))).toBeNull()
    })

    it.each(['5831', '5410', '4010', '6570'])('not on %s, which holds no service: the check asks', (account) => {
      const lines = posted(withPurchaseVatCode(pick(account), euCode))
      expect(lines).toHaveLength(2)
      expect(verdict(euDoc, lines)?.kind).toBe('no_reverse_charge')
    })

    it('a cost split on two rows is declared whole', () => {
      const split: PurchaseVatCodeLine[] = [
        ...pick('5420').map((l) => (l.role === 'cost' ? { ...l, debit_amount: '100' } : l)),
        { account_number: '6540', debit_amount: '33.08', credit_amount: '' },
      ]
      const basis = posted(withPurchaseVatCode(split, euCode)).filter((l) => l.account_number === '4535')
      expect(basis.map((l) => l.debit_amount)).toEqual([100, 33.08])
    })

    it('svensk moms picked on the cost row is a choice against the omvänd moms, never both', () => {
      const blank = (): PurchaseVatCodeLine => ({ account_number: '', debit_amount: '', credit_amount: '' })
      const split = pickDomesticVat(pick('5420'), 0, 0.25, () => undefined, blank)
      expect(split.map((l) => l.account_number)).toEqual(['5420', '2641', '2018'])
      // The split leaves no choice on the row, so the purchase's code would come back beside the 2641 row.
      expect(posted(withPurchaseVatCode(split, euCode)).map((l) => l.account_number)).toContain('2645')
      // The form makes the split a choice (splitLineVat): 2641 alone.
      const chosen = split.map((l, i) => (i === 0 ? { ...l, vat_code: null } : l))
      expect(byAccount(posted(withPurchaseVatCode(chosen, euCode)))).toEqual([
        ['2018', 0, 133.08],
        ['2641', 26.62, 0],
        ['5420', 106.46, 0],
      ])
      // A 2641 row typed by hand already holds the rate: the pick changes no line, only the choice.
      expect(pickDomesticVat(split, 0, 0.25, () => undefined, blank)).toBe(split)
      expect(domesticVatStates(split, () => undefined).get(0)).toMatchObject({ status: 'ready', rate: 0.25 })
    })

    it('a cost moved to 4531 declares the purchase there, and the row beside it follows', () => {
      const split: PurchaseVatCodeLine[] = [
        ...pick('4531').map((l) => (l.role === 'cost' ? { ...l, debit_amount: '100' } : l)),
        { account_number: '6540', debit_amount: '33.08', credit_amount: '' },
      ]
      const lines = posted(withPurchaseVatCode(split, euCode))
      expect(lines.filter((l) => l.account_number === '4535')).toEqual([])
      expect(lines.filter((l) => l.account_number === '4531').map((l) => l.debit_amount)).toEqual([100, 33.08])
    })
  })

  it('a manual or template row never takes the purchase\'s momskod', () => {
    const manual: BookDirectFormLine[] = [{ account_number: '5420', debit_amount: '100', credit_amount: '' }]
    expect(withPurchaseVatCode(manual, code)).toEqual(manual)
  })

  it('a purchase without omvänd moms opens as before', () => {
    const swedish = reading({ supplier: { name: 'Svensk Drift AB', orgNumber: '556677-8899' }, totals: { total: 1250, vatAmount: 250 }, invoice: { invoiceDate: '2026-10-29' } })
    expect(planVatCode(planOf(swedish as Reading))).toBeNull()
    expect(withPurchaseVatCode(open, null)).toBe(open)
    expect(planVatCode(null)).toBeNull()
  })
})

describe('the plan\'s own lines in the verifikat editor', () => {
  it('the bank paid another amount than the invoice says: the cost carries the omvänd moms, on the bank\'s amount', () => {
    const plan = planOf(invoiceFrom(IRELAND), 140)
    expect([plan.ask, plan.reason, plan.lines.length]).toEqual(['editor', 'amount_mismatch', 2])
    const lines = posted(withPurchaseVatCode(formRows(planEditorLines(plan)!), planVatCode(plan)))
    expect(byAccount(lines)).toEqual(
      [['1930', 0, 140], ['2614', 0, 35], ['2645', 35, 0], ['4535', 140, 0], ['4598', 0, 140], ['5420', 140, 0]],
    )
  })

  it('a plan that holds its moms lines already is left as it is, and none without lines', () => {
    const whole = planOf(invoiceFrom(IRELAND), 133.08)
    expect(planEditorLines(whole)).toBe(whole.lines)
    expect(withPurchaseVatCode(formRows(whole.lines), planVatCode(whole))).toEqual(formRows(whole.lines))
    expect(planEditorLines(planOf(invoiceFrom(IRELAND)))).toBeNull()
    expect(planEditorLines(null)).toBeNull()
  })
})

describe('the wiring', () => {
  const source = (file: string) => fs.readFileSync(path.join(process.cwd(), 'src/components', file), 'utf8')

  it('the Inkorg hands the plan\'s omvänd moms to all three editors', () => {
    const focus = source('inkorg/FocusDecision.tsx')
    // "Bokför", the plan's verifikat, paid privately, paid from an account; and the
    // company's own invoice booked against kundfordringar, a sale with no purchase moms.
    expect(focus.match(/<EditKonteringDialog\n/g)).toHaveLength(5)
    expect(focus.match(/<EditKonteringDialog\n(?:(?!\/>)[\s\S])*?purchaseVatCode=\{purchaseVatCode\}/g)).toHaveLength(4)
    expect(focus).toMatch(/<EditKonteringDialog\n\s*open=\{open === 'sale' && !!ownSale\?\.invoiceDate\}(?:(?!\/>)[\s\S])*?lines=\{ownSale\?\.lines \?\? \[\]\}\n\s*onBooked/)
    expect(focus).toMatch(/<BookDirectlyDialog\n(?:(?!\/>)[\s\S])*purchaseVatCode=\{purchaseVatCode\}/)
    expect(focus).toContain('const planLines = planEditorLines(plan)')
  })

  it('the older inbox page opens "Bokför direkt" with it too, read for each opening', () => {
    const workspace = source('extensions/general/InvoiceInboxWorkspace.tsx')
    expect(workspace).toContain('purchaseVatCode={planVatCode(bookDirectPlan?.plan ?? null)}')
    expect(workspace).toContain('purchaseVatPending={bookDirectPlanPending}')
    expect(workspace).toContain('setBookDirectRead((n) => n + 1)')
  })

  it('an editor that takes the omvänd moms when it opens waits until the plan is read', () => {
    const focus = source('inkorg/FocusDecision.tsx')
    expect(focus).toContain("disabled={planPending} onClick={() => setOpen(ownerAccount ? 'owner' : 'editor')}")
    expect(focus).toContain('disabled={planPending} onClick={() => payFrom(lead)}')
    expect(focus).toMatch(/disabled=\{planPending\}>\s*\{t\('action_paid_from_account'\)\}/)
    expect(focus).toContain("disabled={waits || planPending} onClick={() => (oneClick(action) ? book() : setOpen('book'))}")
    expect(source('inkorg/FocusStage.tsx')).toContain('planPending={detailWaiting || planPending}')
  })

  it('"Bokför direkt" posts nothing until the plan and the chart are read, and "Ingen momskod" is a choice of its own', () => {
    const dialog = source('extensions/general/BookDirectlyDialog.tsx')
    expect(dialog).toContain("if (purchaseVatPending || (purchaseVatCode && !chartReady)) return tInbox('book_direct_vat_pending')")
    expect(dialog).toContain('vat_code: code ?? null')
    expect(dialog).toContain('withPurchaseVatCode(lines, purchaseVatCode, vatRowOf ?? undefined)')
  })

  it('the editors post the momskod\'s lines with the typed ones', () => {
    expect(source('extensions/general/BookDirectlyDialog.tsx')).toContain('lines: bookedLines.map(toBookDirectPayloadLine)')
  })

  it('the verifikat form lays the purchase\'s momskod on the cost row it is handed, and posts nothing before the chart is read', () => {
    const dialog = source('extensions/general/EditKonteringDialog.tsx')
    expect(dialog).toContain('...(l.role ? { role: l.role } : {})')
    expect(dialog).toContain('purchaseVatCode={purchaseVatCode}')
    const form = source('bookkeeping/JournalEntryForm.tsx')
    expect(form).toContain('groupVoucherLinesWithVatCodes(withPurchaseVatCode(lines, purchaseVatCode, vatRowOf ?? undefined), vatRowOf)')
    expect(form.match(/hasVatCodeConflict \|\| purchaseVatPending\) \{/g)).toHaveLength(2)
    // Read once: a plan that comes late cannot change a verifikat under review.
    expect(form).toContain('const [purchaseVatCode] = useState(initialPurchaseVatCode)')
    expect(form).toContain('const chosen = code ?? (purchaseVatCode ? null : code)')
    // Svensk moms split out of a row of such a purchase is a choice against its omvänd moms.
    expect(form).toMatch(/purchaseVatCode && domesticVatStates\(ls, domesticVatRowOf\)\.get\(index\)\?\.status === 'ready'\s*\? split\.map\(\(l, i\) => \(i === index \? \{ \.\.\.l, vat_code: null \} : l\)\)/)
  })

  it('a detail read that hangs holds the editors back no longer than the plan does', () => {
    const stage = source('inkorg/FocusStage.tsx')
    expect(stage).toContain('setTimeout(() => setLateKey(key), PLAN_WAIT_MS)')
    expect(stage).toContain('waiting: current === null && lateKey !== key')
  })

  it('a company that is not VAT-registered is still told about omvänd moms on a foreign document', () => {
    expect(source('extensions/general/BookDirectlyDialog.tsx')).toContain('(vatRowOf || isNotVatRegistered(vatRegistered)) && !lineGroups.some((group) => group.code)')
  })
})
