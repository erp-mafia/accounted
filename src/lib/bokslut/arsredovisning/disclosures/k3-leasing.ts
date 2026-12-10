/**
 * A lessee's leasingavtal under K3 kapitel 20: the principle on leasing in
 * note 1 (CAPITALISED_LEASING_PRINCIPLE and the two texts beside it, below),
 * and the notes of a mindre företag, choices of the company, not
 * requirements.
 *
 * K3 (BFNAR 2012:1) asks the notes of a större företag only: 20.12 "En
 * leasetagare som är ett större företag ska lämna följande upplysningar om
 * finansiella leasingavtal: a) Redovisat värde per balansdagen för varje
 * tillgångspost i balansräkningen. b) En allmän beskrivning av ingångna
 * väsentliga leasingavtal.", and 20.14 the same of operationella
 * leasingavtal: the future minimileaseavgifter of icke uppsägningsbara
 * avtal in total, within a year, later than a year but within five and
 * later than five years, the year's kostnadsförda leasingavgifter and a
 * general description. 20.28 extends both to sale-and-lease-back, and the
 * kommentar to 20.29 asks a större företag that uses the relief for the
 * 20.14 note. BFN's introduction: "Vad gäller tilläggsupplysningar behöver
 * dock mindre företag som tillämpar K3 inte lämna upplysningar som enligt
 * ÅRL endast behöver lämnas av större företag." ÅRL itself names no lease
 * disclosure; the K3 element list's reference for a mindre företag's note
 * is ÅRL 5 kap. 1 § andra stycket, which points to 2 kap. 3 §: tilläggs-
 * upplysningar when a rättvisande bild needs them.
 *
 * So both are `voluntary`: unanswered they print nothing, and a company
 * that gives one gives its figures. The operationella leasingavtal come
 * from no register or field (the ledger shows what was paid, not what is
 * owed under an avtal), so the user states them; the finansiella from the
 * register (leasing/register.ts, capitalisedFinanceLeases). Each figure is
 * tagged with the concept of the K3 element list (K3 aktiebolag 2021-10-31,
 * rev 2026-08-31, sheet Noter), laid out as in the K3 examples on
 * taxonomier.se (faststalld-arsredovisning-k3-exempel-2-2020 and -3-2021,
 * Not 4 Operationella leasingavtal - leasetagare); one column, as a
 * mindre företag gives jämförelsetal only in a note on merged posts (K3 3.5
 * kommentaren).
 */
import { roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { roundOre } from '@/lib/money'
import { noteFiguresBody, type NoteFigureRow, type NoteFigures } from '../note-figures'
import type { FinanceLeaseFact } from './facts'
import type { DisclosureAmountField, DisclosureAnswer, DisclosureRequirement } from './types'

const K3 = ['k3'] as const
const SMALLER = ['smaller'] as const
const ALL_SIZES = ['smaller', 'larger'] as const

/**
 * The principle on leasing in note 1 (K3 8.3 andra stycket, whose kommentar
 * names leasing among the principles to give), as one of three texts:
 *   - capitalised (CAPITALISED_LEASING_PRINCIPLE): the books or the register
 *     hold an asset leased under a finansiellt leasingavtal, taken up as
 *     tillgång and skuld (K3 20.5); the operationella leasingavtal are
 *     expensed linearly (20.13);
 *   - the relief of K3 20.29 (RELIEF_LEASING_PRINCIPLE): "I juridisk person
 *     får alla finansiella leasingavtal redovisas som operationella
 *     leasingavtal.";
 *   - operationella leasingavtal only (OPERATIONAL_LEASES_PRINCIPLE), for a
 *     company that chose capitalisation (company_settings.
 *     finance_lease_capitalisation, against the relief) and has no
 *     finansiellt leasingavtal in the year: the first sentence of the
 *     capitalised text (20.13).
 * Neither the books nor the register can show that the company has
 * leasingavtal of the other kinds, so when they hold no leased asset the
 * company is asked, and the relief is printed only when it says it has
 * leasingavtal and has not chosen capitalisation. Assets on a BAS
 * leased-asset account the register did not book are the company's to
 * confirm as finansiella leasingavtal (K3 20.3): the books then contradict
 * the relief.
 */
export const CAPITALISED_LEASING_PRINCIPLE =
  'Leasing: Leasingavgifter för operationella leasingavtal kostnadsförs linjärt i resultaträkningen över leasingperioden. Balansräkningen innehåller leasade tillgångar som redovisas som anläggningstillgång med tillhörande avskrivningar.'
// A finansiellt leasingavtal capitalised in the year that ended before the
// balansdag: the principle (K3 20.5) without saying that the balance sheet
// holds leased assets.
export const CAPITALISED_LEASING_POLICY =
  'Leasing: Leasingavgifter för operationella leasingavtal kostnadsförs linjärt i resultaträkningen över leasingperioden. Finansiella leasingavtal redovisas som tillgång och skuld i balansräkningen, och den leasade tillgången skrivs av.'
export const RELIEF_LEASING_PRINCIPLE =
  'Leasing: Samtliga leasingavtal redovisas som operationella leasingavtal med stöd av undantaget i K3 punkt 20.29, som medger att även finansiella leasingavtal redovisas som operationella i juridisk person. Leasingavgifterna kostnadsförs linjärt i resultaträkningen över leasingperioden.'
export const OPERATIONAL_LEASES_PRINCIPLE =
  'Leasing: Leasingavgifter för operationella leasingavtal kostnadsförs linjärt i resultaträkningen över leasingperioden.'

const kronor = (amount: number) => `${roundWhole(amount).toLocaleString('sv-SE')} kr`

/** The amounts of the note on operationella leasingavtal (K3 20.14 b-e), each with its concept. */
export const OPERATIONAL_LEASE_AMOUNTS: readonly DisclosureAmountField[] = [
  {
    key: 'inom_ett_ar',
    label: 'Inom ett år',
    concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifterInomEttAr',
    required: true,
  },
  {
    key: 'mellan_ett_och_fem_ar',
    label: 'Senare än ett år men inom fem år',
    concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifterMellanEttOchFemAr',
    required: true,
  },
  {
    key: 'senare_an_fem_ar',
    label: 'Senare än fem år',
    concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifterSenareFemAr',
    required: true,
  },
  {
    key: 'kostnadsforda',
    label: 'Räkenskapsårets kostnadsförda leasingavgifter',
    concept: 'OperationellaLeasingavtalLeasetagareKostnadsfordaLeasingavgifter',
    required: false,
  },
]

/** The note on operationella leasingavtal from the stated amounts; null until the periods are all stated. */
function operationalLeaseFigures(answer: DisclosureAnswer): NoteFigures | null {
  const stated = (field: DisclosureAmountField) => {
    const amount = answer.amounts?.[field.key]
    return typeof amount === 'number' ? roundWhole(amount) : null
  }
  const periods = OPERATIONAL_LEASE_AMOUNTS.filter((field) => field.required)
  const amounts = periods.map(stated)
  if (amounts.some((amount) => amount === null)) return null
  const expensedField = OPERATIONAL_LEASE_AMOUNTS.find((field) => !field.required)!
  const expensed = stated(expensedField)
  const rows: NoteFigureRow[] = [
    ...(expensed === null
      ? []
      : [{ kind: 'amount' as const, label: expensedField.label, concept: expensedField.concept, amount: expensed }]),
    { kind: 'heading', label: 'Framtida minimileaseavgifter för icke uppsägningsbara leasingavtal förfaller till betalning enligt följande:' },
    ...periods.map((field, index) => ({ kind: 'amount' as const, label: field.label, concept: field.concept, amount: amounts[index]! })),
    {
      kind: 'amount',
      label: 'Summa',
      concept: 'OperationellaLeasingavtalLeasetagareFramtidaMinimileaseavgifter',
      amount: amounts.reduce((sum: number, amount) => sum + amount!, 0),
      sum: true,
    },
  ]
  return { rows, comment: answer.text?.trim() || null, commentConcept: 'NotOperationellaLeasingavtalLeasetagareKommentar' }
}

/** The concept of the carrying amount per balance sheet post (K3 20.12 a); a post without one prints untagged. */
const FINANCE_LEASE_POST_CONCEPTS: Readonly<Record<string, string>> = {
  ByggnaderMark: 'FinansiellaLeasingavtalLeasetagareByggnaderMark',
  MaskinerAndraTekniskaAnlaggningar: 'FinansiellaLeasingavtalLeasetagareMaskinerAndraTekniskaAnlaggningar',
  InventarierVerktygInstallationer: 'FinansiellaLeasingavtalLeasetagareInventarierVerktygInstallationer',
}

/** The note on finansiella leasingavtal from the register; null when it cannot be given. */
function financeLeaseFigures(fact: FinanceLeaseFact | null | undefined): NoteFigures | null {
  if (!fact?.yearsBooked || fact.posts.length === 0) return null
  return {
    rows: [
      { kind: 'heading', label: 'Redovisat värde per balansdagen för tillgångar som leasas enligt finansiella leasingavtal:' },
      ...fact.posts.map((post) => ({
        kind: 'amount' as const,
        label: post.label,
        concept: post.post ? (FINANCE_LEASE_POST_CONCEPTS[post.post] ?? null) : null,
        amount: post.amount,
      })),
    ],
    comment: null,
    commentConcept: null,
  }
}

/**
 * The register's capitalised leases as the note reads them: the carrying
 * amount of the leased assets summed per balance sheet post of their asset
 * account, in the balance sheet's order. Null when there are none.
 */
export function financeLeaseFact(
  leases: ReadonlyArray<{ row: { asset_account: string }; carrying: number }>,
  yearsBooked: boolean,
  posts: { of: (account: string) => string | null; label: (post: string) => string; order: readonly string[] },
): FinanceLeaseFact | null {
  if (leases.length === 0) return null
  const byPost = new Map<string | null, number>()
  for (const lease of leases) {
    const post = posts.of(lease.row.asset_account)
    byPost.set(post, roundOre((byPost.get(post) ?? 0) + lease.carrying))
  }
  const place = (post: string | null) => (post === null ? Infinity : posts.order.indexOf(post) === -1 ? posts.order.length : posts.order.indexOf(post))
  return {
    yearsBooked,
    posts: [...byPost.entries()]
      .sort(([a], [b]) => place(a) - place(b))
      .map(([post, amount]) => ({ post, label: post ? posts.label(post) : 'Övriga leasade tillgångar', amount })),
  }
}

const figuresText = (figures: NoteFigures | null) => (figures ? noteFiguresBody(figures) : null)

export const K3_LEASING_REQUIREMENTS: readonly DisclosureRequirement[] = [
  {
    id: 'pr.leasing',
    code: 'AR-K3-PRINCIPLES-LEASING',
    title: 'Leasing',
    concept: 'RedovisningsprinciperLeasing',
    sources: ['K3 8.3 andra stycket', 'K3 20.5', 'K3 20.13', 'K3 20.29'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    question: 'Har bolaget leasingavtal?',
    applicability: (ctx) => (ctx.facts.leasedAssets?.capitalised ? 'applies' : 'ask'),
    hint: (ctx) => {
      const assets = ctx.facts.leasedAssets
      if (!assets || assets.capitalised) return null
      const then = assets.capitalisationChosen
        ? 'Bolaget har valt att redovisa finansiella leasingavtal som tillgång och skuld (K3 punkt 20.5), så svarar du ja anger not 1 att leasingavgifterna för operationella leasingavtal kostnadsförs linjärt över leasingperioden (K3 punkt 20.13).'
        : 'Svarar du ja anger not 1 att samtliga leasingavtal redovisas som operationella leasingavtal med stöd av K3 punkt 20.29.'
      return `Ett leasingavtal ger bolaget rätt att använda en tillgång under en avtalad period mot betalning (K3 punkt 20.2). Varken bokföringen (konto 1217 och 1227) eller leasingregistret har något finansiellt leasingavtal under året. ${then}`
    },
    render: (ctx) => {
      const assets = ctx.facts.leasedAssets
      if (assets?.capitalised) return assets.onBalansdag === false ? CAPITALISED_LEASING_POLICY : CAPITALISED_LEASING_PRINCIPLE
      return assets?.capitalisationChosen ? OPERATIONAL_LEASES_PRINCIPLE : RELIEF_LEASING_PRINCIPLE
    },
    missingMessage: 'Ange om bolaget har leasingavtal: not 1 ska ange principen för leasing (K3 punkt 8.3).',
  },
  // The books, not the register, carry leased assets: note 1 says so
  // (pr.leasing), and the company confirms them as finansiella
  // leasingavtal, or corrects the books. A confirmation of its own, with no
  // text, as the K3 notes on ställda säkerheter and eventualförpliktelser
  // have (k3-mindre.ts).
  {
    id: 'pr.leasing_bokforing',
    code: 'AR-K3-PRINCIPLES-LEASING-BOOKS',
    title: 'Leasing: finansiellt leasade tillgångar i bokföringen',
    sources: ['K3 20.3', 'K3 20.5', 'K3 20.29'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'confirmed',
    confirmation:
      'Tillgångarna leasas enligt finansiella leasingavtal, som bolaget redovisar som tillgång och skuld i balansräkningen (K3 punkt 20.5).',
    applicability: (ctx) => ((ctx.facts.leasedAssets?.outsideRegister.length ?? 0) > 0 ? 'applies' : 'not_applicable'),
    hint: (ctx) => {
      const outside = ctx.facts.leasedAssets?.outsideRegister ?? []
      if (outside.length === 0) return null
      const accounts = outside.map((entry) => `konto ${entry.account} ${kronor(entry.amount)}`).join(', ')
      return `Bokföringen har finansiellt leasade tillgångar som leasingregistret inte har bokfört (${accounts}). Not 1 anger därför att leasade tillgångar redovisas som anläggningstillgångar, och inte undantaget i K3 punkt 20.29. Hör tillgångarna inte till finansiella leasingavtal: rätta bokföringen.`
    },
    missingMessage:
      'Bokföringen har finansiellt leasade tillgångar (konto 1217 eller 1227) som leasingregistret inte har bokfört: bekräfta att de leasas enligt finansiella leasingavtal som bolaget redovisar som tillgång och skuld (K3 punkt 20.5), eller rätta bokföringen.',
  },
  {
    id: 'not.operationella_leasingavtal',
    code: 'AR-K3-NOTE-OPERATIONAL-LEASES',
    title: 'Operationella leasingavtal',
    concept: 'NotOperationellaLeasingavtalLeasetagare',
    sources: ['K3 20.14 (större företag)', 'ÅRL 2 kap. 3 §'],
    frameworks: K3,
    sizes: SMALLER,
    placement: 'note',
    producer: 'typed',
    voluntary: true,
    question: 'Vill bolaget lämna en not om sina operationella leasingavtal, med de framtida minimileaseavgifterna?',
    textLabel: 'Allmän beskrivning av väsentliga leasingavtal (frivillig).',
    amounts: OPERATIONAL_LEASE_AMOUNTS,
    applicability: () => 'ask',
    hint: () =>
      'Ett mindre företag behöver inte lämna noten: K3 punkt 20.14 kräver den av större företag. Lämna den om den behövs för en rättvisande bild (ÅRL 2 kap. 3 §). Beloppen är de framtida minimileaseavgifterna per balansdagen för leasingavtal som inte går att säga upp.',
    render: (_ctx, answer) => figuresText(operationalLeaseFigures(answer)),
    figures: (_ctx, answer) => operationalLeaseFigures(answer),
    missingMessage:
      'Operationella leasingavtal: ange de framtida minimileaseavgifterna inom ett år, senare än ett år men inom fem år och senare än fem år, eller svara att bolaget inte lämnar noten.',
  },
  {
    id: 'not.finansiella_leasingavtal',
    code: 'AR-K3-NOTE-FINANCE-LEASES',
    title: 'Finansiella leasingavtal',
    concept: 'NotFinansiellaLeasingavtalLeasetagare',
    sources: ['K3 20.12 a (större företag)', 'ÅRL 2 kap. 3 §'],
    frameworks: K3,
    sizes: SMALLER,
    placement: 'note',
    producer: 'generated',
    voluntary: true,
    question: 'Vill bolaget lämna en not om redovisat värde för de tillgångar det leasar enligt finansiella leasingavtal?',
    applicability: (ctx) => (ctx.facts.financeLeases ? 'ask' : 'not_applicable'),
    hint: () =>
      'Ett mindre företag behöver inte lämna noten: K3 punkt 20.12 kräver den av större företag. Beloppen kommer från leasingregistret.',
    satisfiedByFacts: (ctx) => financeLeaseFigures(ctx.facts.financeLeases) !== null,
    render: (ctx) => figuresText(financeLeaseFigures(ctx.facts.financeLeases)),
    figures: (ctx) => financeLeaseFigures(ctx.facts.financeLeases),
    missingMessage:
      'Finansiella leasingavtal: leasingregistret har inte bokfört året, eller ett tidigare år sedan avtalen började, så de redovisade värdena per balansdagen är inte kända. Bokför åren i leasingregistret, eller svara att bolaget inte lämnar noten.',
  },
]
