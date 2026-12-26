import { describe, it, expect, vi } from 'vitest'
import {
  createMockSupabase,
  createQueuedMockSupabase,
  makeTransaction,
  makeCategorizationTemplate,
  makeSIEVoucher,
} from '@/tests/helpers'
import {
  normalizeCounterpartyName,
  namesCounterparty,
  mappingPatternNamesCounterparty,
  calculateConfidence,
  findCounterpartyTemplate,
  buildMappingResultFromCounterpartyTemplate,
  upsertCounterpartyTemplate,
  resolveSource,
  insertOrUpdateTemplate,
  loadCounterpartyTemplateMatch,
  populateTemplatesFromSieVouchers,
  patternDirection,
  patternReplayPlan,
  referenceFreeKey,
  verifikatTemplateShape,
} from '../counterparty-templates'
import { buildTransactionEntryLines } from '../transaction-entries'
import { reconcileRcBasisWithCostLines } from '../rc-basis-reconcile'
import { chartVatTreatmentsOf, type ChartVatTreatments } from '../vat-entries'
import { buildMappingResultFromCategory } from '../category-mapping'
import { buildMappingResultFromTemplate, findMatchingTemplates, getTemplateById } from '../booking-templates'
import { roundOre } from '@/lib/money'
import { FALLBACK_DESCRIPTION } from '@/lib/transactions/external-id'
import type { TemplateUpsertParams } from '../counterparty-templates'
import type { CategorizationTemplate, LinePatternEntry } from '@/types'
import type { SIETransactionLine } from '@/lib/import/types'
import { ACCOUNT_RUTA } from '@/lib/reports/vat-declaration'

/** The company's momskoder: account -> momskod, or [momskod, momssats]. */
function chartOf(codes: Record<string, string | [string, number]>): ChartVatTreatments {
  return chartVatTreatmentsOf(Object.entries(codes).map(([account_number, code]) => ({
    account_number,
    default_vat_treatment: Array.isArray(code) ? code[0] : code,
    default_vat_rate: Array.isArray(code) ? code[1] : null,
  })))
}

describe('counterparty-templates', () => {
  // ── Normalization ──────────────────────────────────────────

  describe('normalizeCounterpartyName', () => {
    it('strips KORTKÖP prefix', () => {
      expect(normalizeCounterpartyName('KORTKÖP ICA MAXI')).toBe('ica maxi')
    })

    it('strips SWISH prefix', () => {
      expect(normalizeCounterpartyName('SWISH ANDERS JOHANSSON')).toBe('anders johansson')
    })

    it('strips BANKGIRO prefix', () => {
      expect(normalizeCounterpartyName('BANKGIRO TELIA SVERIGE AB')).toBe('telia sverige')
    })

    it('strips AUTOGIRO prefix', () => {
      expect(normalizeCounterpartyName('AUTOGIRO FOLKSAM')).toBe('folksam')
    })

    it('strips trailing dates (YYYYMMDD)', () => {
      expect(normalizeCounterpartyName('ICA MAXI 20240615')).toBe('ica maxi')
    })

    it('strips trailing dates (YYYY-MM-DD)', () => {
      expect(normalizeCounterpartyName('TELIA 2024-06-15')).toBe('telia')
    })

    it('strips inline dates', () => {
      expect(normalizeCounterpartyName('SPOTIFY 20240615 PREMIUM')).toBe('spotify premium')
    })

    it('strips invoice references', () => {
      expect(normalizeCounterpartyName('LEVERANTÖR F2024001')).toBe('leverantör')
    })

    it('strips trailing digit sequences (4+)', () => {
      expect(normalizeCounterpartyName('CLAS OHLSON 12345')).toBe('clas ohlson')
    })

    it('strips Swedish company suffixes (AB, HB, KB)', () => {
      expect(normalizeCounterpartyName('SPOTIFY AB')).toBe('spotify')
    })

    it('handles combined prefixes and dates', () => {
      expect(normalizeCounterpartyName('KORTKÖP TELIA SVERIGE AB 20240615')).toBe('telia sverige')
    })

    it('preserves meaningful content', () => {
      expect(normalizeCounterpartyName('HEMKÖP LINNÉ')).toBe('hemköp linné')
    })

    it('collapses trailing personal initials and month labels to one merchant', () => {
      // Regression: three identical ngrok bookings ("ngrok JW", "Ngrok Mars",
      // "ngrok JW") splintered into separate counterparty names, so matching
      // never learned. They must all normalize to the same canonical merchant.
      expect(normalizeCounterpartyName('ngrok JW')).toBe('ngrok')
      expect(normalizeCounterpartyName('Ngrok Mars')).toBe('ngrok')
      expect(normalizeCounterpartyName('SPOTIFY januari')).toBe('spotify')
      expect(normalizeCounterpartyName('ICA MAXI AK')).toBe('ica maxi')
    })

    it('does not strip multi-letter trailing words or 3+ letter brands', () => {
      // Conservative guard: only 1-2 char all-caps initials and month tokens go.
      expect(normalizeCounterpartyName('SWISH ANDERS JOHANSSON')).toBe('anders johansson')
      expect(normalizeCounterpartyName('NORDEA SEB')).toBe('nordea seb') // SEB is 3 chars: kept
      expect(normalizeCounterpartyName('KLARNA')).toBe('klarna')         // single token kept
    })

    it('reduces card-network descriptors to the merchant segment', () => {
      // The Anthropic splinter bug: the per-charge tail after '*' (product,
      // ref, city) changes between charges, so keeping it makes every
      // recurring foreign SaaS subscription a new counterparty each month.
      expect(normalizeCounterpartyName('ANTHROPIC* CLAUDE SUB SAN FRANCISCO')).toBe('anthropic')
      expect(normalizeCounterpartyName('ANTHROPIC*CLAUDE SUB +14155551234')).toBe('anthropic')
      expect(normalizeCounterpartyName('AMZN MKTP SE*A12B34CD5')).toBe('amzn mktp')
    })

    it('keeps the merchant AFTER the star for processor descriptors', () => {
      expect(normalizeCounterpartyName('PAYPAL *SPOTIFY')).toBe('spotify')
      expect(normalizeCounterpartyName('SQ *BLUE BOTTLE COFFEE')).toBe('blue bottle coffee')
      expect(normalizeCounterpartyName('KLARNA*BOOZT FASHION')).toBe('boozt fashion')
    })
  })

  // ── Confidence ─────────────────────────────────────────────

  describe('calculateConfidence', () => {
    it('returns ~0.45 for occurrence_count = 1', () => {
      const c = calculateConfidence(1)
      expect(c).toBeCloseTo(0.45, 1)
    })

    it('grows logarithmically', () => {
      const c1 = calculateConfidence(1)
      const c5 = calculateConfidence(5)
      const c10 = calculateConfidence(10)
      expect(c5).toBeGreaterThan(c1)
      expect(c10).toBeGreaterThan(c5)
      // Growth should slow down
      expect(c10 - c5).toBeLessThan(c5 - c1)
    })

    it('caps at 0.95', () => {
      expect(calculateConfidence(100)).toBe(0.95)
      expect(calculateConfidence(1000)).toBe(0.95)
    })

    it('never exceeds 0.95', () => {
      for (let i = 1; i <= 50; i++) {
        expect(calculateConfidence(i)).toBeLessThanOrEqual(0.95)
      }
    })
  })

  // ── Lookup ─────────────────────────────────────────────────

  describe('findCounterpartyTemplate', () => {
    it('returns null for transaction without merchant name', async () => {
      const { supabase } = createMockSupabase()
      const tx = makeTransaction({ merchant_name: null, description: '', original_description: null })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)
      expect(result).toBeNull()
    })

    it('returns exact alias match with full confidence', async () => {
      const template = makeCategorizationTemplate({
        confidence: 0.8,
        counterparty_aliases: ['telia sverige ab'],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()

      // Batch query returns all templates
      enqueue({ data: [template] })

      const tx = makeTransaction({ merchant_name: 'Telia Sverige AB' })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('exact_alias')
      expect(result!.confidence).toBe(0.8)
    })

    it('falls through to exact normalized when alias misses', async () => {
      const template = makeCategorizationTemplate({
        counterparty_name: 'telia',
        confidence: 0.8,
        counterparty_aliases: ['telia ab'],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()

      // Batch query returns all templates (alias won't match 'Telia')
      enqueue({ data: [template] })

      const tx = makeTransaction({ merchant_name: 'Telia' })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('exact_normalized')
      expect(result!.confidence).toBeCloseTo(0.76, 1) // 0.8 * 0.95
    })

    it('falls through to fuzzy match within Levenshtein threshold', async () => {
      const template = makeCategorizationTemplate({
        counterparty_name: 'telia',
        confidence: 0.8,
        counterparty_aliases: ['telia ab'],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()

      // Batch query returns all templates
      enqueue({ data: [template] })

      // "teliq" has Levenshtein distance 1 from "telia"
      const tx = makeTransaction({ merchant_name: 'Teliq' })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('fuzzy')
      expect(result!.confidence).toBeLessThan(0.8)
      expect(result!.confidence).toBeGreaterThan(0)
    })

    it('returns null when fuzzy match exceeds threshold', async () => {
      const template = makeCategorizationTemplate({
        counterparty_name: 'telia',
        confidence: 0.8,
        counterparty_aliases: ['telia ab'],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()

      // Batch query returns all templates
      enqueue({ data: [template] })

      // "xxxxx" has Levenshtein distance 5 from "telia"
      const tx = makeTransaction({ merchant_name: 'XXXXX' })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).toBeNull()
    })

    it('returns null when no templates exist', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()

      // Batch query returns empty
      enqueue({ data: [] })

      const tx = makeTransaction({ merchant_name: 'Unknown Company' })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).toBeNull()
    })

    it('anchors identity on original_description: a template learned from the full bank string matches a stripped working title', async () => {
      // Era-stability regression: the ingest boundary strips the trailing
      // channel phrase off description ("SPOTIFY AB Kortköp" → "SPOTIFY AB"),
      // but templates learned BEFORE that carry keys/aliases derived from the
      // full string. Matching must read the immutable original, or a
      // single-distinctive-token template (occurrence 1, below the
      // MIN_SINGLE_TOKEN_OCCURRENCES gate) silently stops matching.
      const fullString = 'SPOTIFY AB Kortköp'
      const template = makeCategorizationTemplate({
        counterparty_name: normalizeCounterpartyName(fullString),
        confidence: 0.8,
        counterparty_aliases: [fullString.toLowerCase()],
        occurrence_count: 1,
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [template] })

      const tx = makeTransaction({
        merchant_name: null,
        description: 'SPOTIFY AB', // stripped working title
        original_description: fullString, // immutable bank original
      })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('exact_alias')
    })

    it('token-subset matches a template token buried in a card descriptor', async () => {
      // The reported Anthropic case: a template learned from manual bookings
      // ("Claude Dec" -> "claude") must match the bank's card descriptor even
      // though the strings differ by whole words, not typos.
      const template = makeCategorizationTemplate({
        counterparty_name: 'claude',
        confidence: 0.8,
        counterparty_aliases: ['claude dec'],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [template] })

      const tx = makeTransaction({
        merchant_name: null,
        description: 'ANTHROPIC* CLAUDE SUB SAN FRANCISCO',
        original_description: 'ANTHROPIC* CLAUDE SUB SAN FRANCISCO',
      })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('token_subset')
      expect(result!.confidence).toBeCloseTo(0.68, 2) // 0.8 * 0.85
    })

    it('token-subset matches a card-core descriptor against a legacy splintered template', async () => {
      // Templates learned before card-core normalization stored the full
      // descriptor; the new normalized core must still find them.
      const template = makeCategorizationTemplate({
        counterparty_name: 'anthropic claude sub san francisco',
        confidence: 0.7,
        counterparty_aliases: [],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [template] })

      const tx = makeTransaction({
        merchant_name: null,
        description: 'ANTHROPIC*CLAUDE SUB LONDON',
        original_description: 'ANTHROPIC*CLAUDE SUB LONDON',
      })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('token_subset')
    })

    it('suppresses single-token matches without booking history behind them', async () => {
      // A template named after a common first name (one prior booking) must
      // not vacuum up an unrelated SWISH transfer that shares the name.
      const template = makeCategorizationTemplate({
        counterparty_name: 'anders',
        confidence: 0.5,
        occurrence_count: 1,
        counterparty_aliases: [],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [template] })

      const tx = makeTransaction({
        merchant_name: null,
        description: 'SWISH ANDERS JOHANSSON',
        original_description: 'SWISH ANDERS JOHANSSON',
      })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).toBeNull()
    })

    it('multi-token agreement matches without an occurrence floor', async () => {
      const template = makeCategorizationTemplate({
        counterparty_name: 'blue bottle',
        confidence: 0.5,
        occurrence_count: 1,
        counterparty_aliases: [],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [template] })

      const tx = makeTransaction({
        merchant_name: null,
        description: 'SQ *BLUE BOTTLE COFFEE OAKLAND',
        original_description: 'SQ *BLUE BOTTLE COFFEE OAKLAND',
      })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('token_subset')
    })

    it('never token-matches on generic tokens alone', async () => {
      // A template whose name is all generic/geo words must not vacuum up
      // every descriptor mentioning them.
      const template = makeCategorizationTemplate({
        counterparty_name: 'sverige',
        confidence: 0.9,
        counterparty_aliases: [],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [template] })

      const tx = makeTransaction({ merchant_name: 'IKEA SVERIGE STOCKHOLM' })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).toBeNull()
    })

    describe('what surrounds a merchant is not the merchant', () => {
      // SEB and Swedbank end every card row with "Kortköp/uttag", which the
      // key normalizer folds to one word, put the card's own token before it,
      // and the card network pads the city on after the name. In production
      // a template learned from one purchase was offered for every other
      // purchase on that card, and a restaurant in San Francisco was offered
      // the account of a software vendor there.
      const cardRow = (name: string) =>
        makeTransaction({ merchant_name: null, description: name, original_description: `${name} Kortköp/uttag` })
      const learnedFrom = (bankLine: string, occurrence_count: number) =>
        makeCategorizationTemplate({
          counterparty_name: normalizeCounterpartyName(bankLine),
          confidence: 0.8,
          occurrence_count,
          counterparty_aliases: [],
        })
      const match = async (template: ReturnType<typeof learnedFrom>, tx: ReturnType<typeof makeTransaction>) => {
        const { supabase, enqueue } = createQueuedMockSupabase()
        enqueue({ data: [template] })
        return findCounterpartyTemplate(supabase as never, 'user-1', tx)
      }

      it('does not offer another merchant in the same city, however often that one was booked', async () => {
        const resend = 'RESEND                SAN FRANCISCO Kortköp/uttag'
        expect(normalizeCounterpartyName(resend)).toBe('resend san francisco kortköputtag')
        const row = cardRow('BUN MEE               SAN FRANCISCO')

        expect(await match(learnedFrom(resend, 1), row)).toBeNull()
        expect(await match(learnedFrom(resend, 12), row)).toBeNull()
      })

      it('does not offer the short-named merchant to the next one in that city either', async () => {
        const bunMee = learnedFrom('BUN MEE               SAN FRANCISCO Kortköp/uttag', 12)

        expect(await match(bunMee, cardRow('CHEZ PANISSE          SAN FRANCISCO'))).toBeNull()
      })

      it('holds for a city of several words, where the shared words alone would have been evidence enough', async () => {
        const figma = learnedFrom('FIGMA                 MOUNTAIN VIEW Kortköp/uttag', 12)

        expect(await match(figma, cardRow('BUN MEE               MOUNTAIN VIEW'))).toBeNull()
      })

      it('never offers the first merchant a card was used at for the other purchases on that card', async () => {
        const sl = learnedFrom('SL              K1631 Kortköp/uttag', 2)
        expect(sl.counterparty_name).toBe('sl k1631 kortköputtag')

        expect(await match(sl, cardRow('Burger King 6008 Burge K1631'))).toBeNull()
        // Nor by spelling: next to the shared tail, two short names are a few edits apart.
        expect(await match(sl, cardRow('APO AB          K1631'))).toBeNull()
        expect(await match(learnedFrom('Ryde Sweden AB  K8781 Kortköp/uttag', 12), cardRow('OK Q8 K8781'))).toBeNull()
      })

      it('never counts a bare KORT in front of the merchant as a shared name', async () => {
        const power = makeCategorizationTemplate({ counterparty_name: 'kort power linkoping 97', occurrence_count: 1, counterparty_aliases: [] })
        const row = makeTransaction({ merchant_name: null, description: 'KORT             EKO LINKOPING   97', original_description: 'KORT             EKO LINKOPING   97' })

        expect(await match(power, row)).toBeNull()
      })

      it('finds the same merchant on another card, with or without booking history behind it', async () => {
        const thomann = learnedFrom('THOMANN DE SE   K7739 Kortköp/uttag', 1)

        const result = await match(thomann, cardRow('THOMANN DE SE   K2110'))
        expect(result?.matchMethod).toBe('token_subset')
      })

      it('still finds the same merchant when the rest of the line differs', async () => {
        const spotify = await match(learnedFrom('SPOTIFY STOCKHOLM Kortköp/uttag', 3), cardRow('SPOTIFY P0A1B2 GÖTEBORG'))
        expect(spotify?.matchMethod).toBe('token_subset')

        const hetzner = makeCategorizationTemplate({ counterparty_name: 'hetzner com', occurrence_count: 11, counterparty_aliases: [] })
        const row = makeTransaction({ merchant_name: null, description: 'HETZNER ONLINE GMBH', original_description: 'HETZNER ONLINE GMBH' })
        expect((await match(hetzner, row))?.matchMethod).toBe('token_subset')
      })
    })

    it('prefers exact normalized over token subset', async () => {
      const exact = makeCategorizationTemplate({
        id: 'tmpl-exact',
        counterparty_name: 'anthropic',
        confidence: 0.8,
        counterparty_aliases: [],
      })
      const tokenish = makeCategorizationTemplate({
        id: 'tmpl-token',
        counterparty_name: 'claude',
        confidence: 0.8,
        counterparty_aliases: [],
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [tokenish, exact] })

      const tx = makeTransaction({
        merchant_name: null,
        description: 'ANTHROPIC* CLAUDE SUB SAN FRANCISCO',
        original_description: 'ANTHROPIC* CLAUDE SUB SAN FRANCISCO',
      })
      const result = await findCounterpartyTemplate(supabase as never, 'user-1', tx)

      expect(result).not.toBeNull()
      expect(result!.matchMethod).toBe('exact_normalized')
      expect(result!.template.id).toBe('tmpl-exact')
    })

    describe('lines that name no counterparty (PostHog PH 118)', () => {
      // Handelsbanken writes "INTERNET BET <n>" on every internet-bank
      // payment. A template learned from one of them was proposed for the
      // next one through the fuzzy tier ("internet bet 4" is one edit from
      // "internet bet 1"), whoever was actually paid.
      const internetBet1 = (overrides: Parameters<typeof makeCategorizationTemplate>[0] = {}) =>
        makeCategorizationTemplate({
          id: 'tmpl-internet-bet',
          counterparty_name: normalizeCounterpartyName('INTERNET BET 1'),
          counterparty_aliases: ['internet bet 1'],
          debit_account: '6530',
          occurrence_count: 1,
          confidence: calculateConfidence(1),
          ...overrides,
        })
      const bankLine = (text: string) => makeTransaction({ merchant_name: null, description: text, original_description: text })

      it('"INTERNET BET 4" does not match a template learned from "Internet Bet 1"', async () => {
        const { supabase, enqueue } = createQueuedMockSupabase()
        enqueue({ data: [internetBet1()] })

        const result = await findCounterpartyTemplate(supabase as never, 'company-1', bankLine('INTERNET BET 4'))

        expect(result).toBeNull()
      })

      it.each([
        ['the same number (exact tier)', 'INTERNET BET 1', 1],
        ['booking history behind the template (token tier)', 'INTERNET BET 7', 5],
      ])('does not match on %s either', async (_label, text, occurrences) => {
        const { supabase, enqueue } = createQueuedMockSupabase()
        enqueue({ data: [internetBet1({ occurrence_count: occurrences, confidence: calculateConfidence(occurrences) })] })

        const result = await findCounterpartyTemplate(supabase as never, 'company-1', bankLine(text))

        expect(result).toBeNull()
      })

      it('a real merchant behind the same bank wording still matches, and the wording-only template cannot win it', async () => {
        const insurer = makeCategorizationTemplate({
          id: 'tmpl-if',
          counterparty_name: 'if skadeförsäkring',
          counterparty_aliases: [],
          debit_account: '6310',
          occurrence_count: 3,
          confidence: calculateConfidence(3),
        })
        const { supabase, enqueue } = createQueuedMockSupabase()
        // Listed after the insurer with more history: without the guard it
        // would win the token tie on "internet".
        enqueue({ data: [insurer, internetBet1({ occurrence_count: 5 })] })

        const result = await findCounterpartyTemplate(
          supabase as never,
          'company-1',
          bankLine('INTERNET BET 1 IF SKADEFÖRSÄKRING'),
        )

        expect(result?.template.id).toBe('tmpl-if')
        expect(result?.matchMethod).toBe('token_subset')
      })

      it('a card purchase with the bank wording in front still matches its merchant', async () => {
        const ica = makeCategorizationTemplate({ id: 'tmpl-ica', counterparty_name: 'ica maxi', counterparty_aliases: [] })
        const { supabase, enqueue } = createQueuedMockSupabase()
        enqueue({ data: [ica] })

        const result = await findCounterpartyTemplate(supabase as never, 'company-1', bankLine('Kortköp 260612 ICA MAXI'))

        expect(result?.template.id).toBe('tmpl-ica')
        expect(result?.matchMethod).toBe('exact_normalized')
      })

      it.each([
        ['INTERNET BET 4', false],
        ['Överföring via internet 5541', false],
        ['Autogiro', false],
        ['INTERNET BET 1 IF SKADEFÖRSÄKRING', true],
        ['Kortköp 260612 ICA MAXI', true],
        ['Telia Sverige AB', true],
      ])('namesCounterparty(%j) is %s', (text, expected) => {
        expect(namesCounterparty(text)).toBe(expected)
      })

      // A mapping rule's merchant pattern is the escaped merchant text
      // (saveUserMappingRule); read back as text it names someone or no one
      // (crm#1707).
      it.each([
        ['INSÄTTNING', false],
        ['KORTKÖP', false],
        ['ÖVERFÖRING', false],
        ['BG-BETALNING', false],
        ['Insättning 4455-1234', false],
        ['INSÄTTNING STRIPE', true],
        ['KORTKÖP 260612 ICA MAXI', true],
        ['Test \\(Pty\\) Ltd\\.', true],
      ])('mappingPatternNamesCounterparty(%j) is %s', (pattern, expected) => {
        expect(mappingPatternNamesCounterparty(pattern)).toBe(expected)
      })

      // The bank feed stores FALLBACK_DESCRIPTION on a row the bank sent no
      // text for. Every such row carries it, so it names no one: a transfer
      // between the company's own accounts booked on one of them (D 1930 /
      // K 1931) was proposed for every later row without text.
      describe('the title the feed stores on a row without text', () => {
        const placeholderTemplate = (overrides: Parameters<typeof makeCategorizationTemplate>[0] = {}) =>
          makeCategorizationTemplate({
            id: 'tmpl-placeholder',
            counterparty_name: normalizeCounterpartyName(FALLBACK_DESCRIPTION),
            counterparty_aliases: [FALLBACK_DESCRIPTION.toLowerCase()],
            debit_account: '1930',
            credit_account: '1931',
            vat_treatment: null,
            vat_account: null,
            occurrence_count: 1,
            confidence: calculateConfidence(1),
            source: 'user_approved',
            ...overrides,
          })

        it.each([
          [FALLBACK_DESCRIPTION, false],
          ['OKÄND TRANSAKTION', false],
          [' okänd transaktion ', false],
          [normalizeCounterpartyName(FALLBACK_DESCRIPTION), false],
          ['Okänd transaktion Telia', true],
        ])('namesCounterparty(%j) is %s', (text, expected) => {
          expect(namesCounterparty(text)).toBe(expected)
        })

        it('a template learned under it is not proposed for the next row without text', async () => {
          const { supabase, enqueue } = createQueuedMockSupabase()
          enqueue({ data: [placeholderTemplate()] })

          const result = await findCounterpartyTemplate(supabase as never, 'company-1', bankLine(FALLBACK_DESCRIPTION))

          expect(result).toBeNull()
        })

        it('a counterpart that took it as an alias is not proposed for a row without text either', async () => {
          const telia = makeCategorizationTemplate({
            id: 'tmpl-telia',
            counterparty_aliases: ['telia sverige ab', FALLBACK_DESCRIPTION.toLowerCase()],
          })
          const { supabase, enqueue } = createQueuedMockSupabase()
          enqueue({ data: [telia] })

          const result = await findCounterpartyTemplate(supabase as never, 'company-1', bankLine(FALLBACK_DESCRIPTION))

          expect(result).toBeNull()
        })

        it('a real counterparty still matches beside such a template', async () => {
          const telia = makeCategorizationTemplate({ id: 'tmpl-telia' })
          const { supabase, enqueue } = createQueuedMockSupabase()
          enqueue({ data: [placeholderTemplate({ occurrence_count: 9 }), telia] })

          const result = await findCounterpartyTemplate(supabase as never, 'company-1', bankLine('Telia Sverige AB'))

          expect(result?.template.id).toBe('tmpl-telia')
        })
      })
    })
  })

  // ── Build MappingResult ────────────────────────────────────

  describe('buildMappingResultFromCounterpartyTemplate', () => {
    it('builds correct MappingResult for expense with VAT', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
        vat_treatment: 'standard_25',
        occurrence_count: 10,
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({ amount: -1250 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.debit_account).toBe('6200')
      expect(result.credit_account).toBe('1930')
      expect(result.confidence).toBe(0.85)
      expect(result.vat_lines.length).toBe(1)
      expect(result.vat_lines[0].account_number).toBe('2641')
      expect(result.vat_lines[0].debit_amount).toBeGreaterThan(0)
      expect(result.rule).toBeNull()
      expect(result.description).toContain('telia')
      expect(result.description).toContain('10 ggr')
    })

    it('builds correct MappingResult for expense without VAT', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6570',
        credit_account: '1930',
        vat_treatment: null,
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({ amount: -50 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.debit_account).toBe('6570')
      expect(result.vat_lines).toHaveLength(0)
    })

    it('builds correct MappingResult for reverse charge', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6540',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.8 }
      const tx = makeTransaction({ amount: -5000 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'aktiebolag')

      // #2919: the replay books the complete set, basis pair included, so a
      // learned reverse-charge counterparty no longer repeats the ruta 20-24
      // gap on every purchase.
      expect(result.vat_lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['2645', 1250, 0],
        ['2614', 0, 1250],
        ['4535', 5000, 0],
        ['4598', 0, 5000],
      ])
      const lines = buildTransactionEntryLines(tx, result)
      const debits = roundOre(lines.reduce((s, l) => s + l.debit_amount, 0))
      const credits = roundOre(lines.reduce((s, l) => s + l.credit_amount, 0))
      expect(debits).toBe(credits)
      expect(lines.find((l) => l.account_number === '6540')?.debit_amount).toBe(5000)
    })

    it('replays a reverse-charge template learned on a basis account without a second basis pair', () => {
      const template = makeCategorizationTemplate({
        debit_account: '4531',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.8 }
      // The booking door settles the pair on the debit account (rc-basis-reconcile.ts).
      const result = reconcileRcBasisWithCostLines(
        buildMappingResultFromCounterpartyTemplate(match, makeTransaction({ amount: -5000 }), 'aktiebolag'),
        new Map(),
      )
      expect(result.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
    })

    it('replays a learned reverse-charge pair on an account whose momskod reports ruta 20-24 without a second basis pair (crm#1096)', () => {
      // An SIE-learned purchase on the company's own EU-goods account: the
      // chart's momskod puts 4056 in ruta 20, so 4535/4598 would count it twice.
      const template = makeCategorizationTemplate({
        debit_account: '4056',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.8 }
      const tx = makeTransaction({ amount: -5000 })
      const built = buildMappingResultFromCounterpartyTemplate(match, tx, 'aktiebolag')
      const chart = chartOf({ '4056': 'reverse_charge_eu_goods' })

      const result = reconcileRcBasisWithCostLines(built, chart)
      expect(result.vat_lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['2645', 1250, 0],
        ['2614', 0, 1250],
      ])
      const lines = buildTransactionEntryLines(tx, result)
      expect(roundOre(lines.reduce((s, l) => s + l.debit_amount, 0))).toBe(roundOre(lines.reduce((s, l) => s + l.credit_amount, 0)))
      expect(lines.find((l) => l.account_number === '4056')?.debit_amount).toBe(5000)

      // A refund against the same template takes neither pair leg back out.
      const refund = reconcileRcBasisWithCostLines(
        buildMappingResultFromCounterpartyTemplate(match, makeTransaction({ amount: 5000 }), 'aktiebolag'),
        chart,
      )
      expect(refund.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
    })

    /** A client that records every categorization_templates insert; no template exists yet. */
    const recordingClient = () => {
      const inserted: Record<string, unknown>[] = []
      const updated: Record<string, unknown>[] = []
      const chain = {
        select: () => chain,
        eq: () => chain,
        contains: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => ({ data: null, error: null }),
        insert: async (payload: Record<string, unknown>) => {
          inserted.push(payload)
          return { error: null }
        },
        update: (payload: Record<string, unknown>) => {
          updated.push(payload)
          return chain
        },
      }
      const from = vi.fn(() => chain)
      return { supabase: { from } as never, from, inserted, updated }
    }

    it('learns an EU-services reverse-charge purchase and replays the same lines (round trip)', async () => {
      // What gnubok_categorize_transaction books for reverse_charge ...
      const tx = makeTransaction({ merchant_name: 'Google Play', amount: -250, date: '2026-09-01' })
      const booked = buildMappingResultFromCategory(
        'expense_software', tx, true, 'aktiebolag', 'reverse_charge', null, null, 'eu_services',
      )
      booked.debit_account = '6540' // account_override
      const { supabase, inserted } = recordingClient()
      await upsertCounterpartyTemplate(supabase, 'company-1', tx, booked, 'user_approved')

      // ... is learned as a reverse-charge pair on the cost account ...
      expect(inserted).toHaveLength(1)
      expect(inserted[0]).toMatchObject({
        debit_account: '6540',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
        vat_account: '2645',
      })

      // ... and the next purchase replays fiktiv moms AND the basis pair. The
      // template stores no seller country; its replay is EU services, which is
      // what was booked, so the round trip holds.
      const template = makeCategorizationTemplate({
        debit_account: inserted[0].debit_account as string,
        credit_account: inserted[0].credit_account as string,
        vat_treatment: 'reverse_charge',
        vat_account: '2645',
      })
      const next = buildMappingResultFromCounterpartyTemplate(
        { template, matchMethod: 'exact_alias', confidence: 0.8 },
        makeTransaction({ merchant_name: 'Google Play', amount: -250 }),
        'aktiebolag',
      )
      expect(next.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614', '4535', '4598'])
      expect(next.vat_lines.map((l) => l.account_number)).toEqual(booked.vat_lines.map((l) => l.account_number))
    })

    it('learns the box of a reverse-charge purchase from outside the EU, and replays it in ruta 22 (round trip)', async () => {
      const tx = makeTransaction({ merchant_name: 'Google Play', amount: -250, date: '2026-09-01' })
      const booked = buildMappingResultFromCategory(
        'expense_software', tx, true, 'aktiebolag', 'reverse_charge', null, null, 'non_eu_services',
      )
      expect(booked.vat_lines.map((l) => l.account_number)).toContain('4531')
      const { supabase, inserted, updated } = recordingClient()
      await upsertCounterpartyTemplate(supabase, 'company-1', tx, booked, 'user_approved')
      expect(updated).toEqual([])
      expect(inserted).toHaveLength(1)
      expect(inserted[0]).toMatchObject({ debit_account: '5420', vat_treatment: 'reverse_charge', reverse_charge_kind: 'non_eu_services' })

      const next = buildMappingResultFromCounterpartyTemplate(
        { template: makeCategorizationTemplate(inserted[0] as Partial<CategorizationTemplate>), matchMethod: 'exact_alias', confidence: 0.8 },
        tx,
        'aktiebolag',
      )
      expect(next.vat_lines).toEqual(booked.vat_lines)
    })

    it('still learns a purchase booked straight on a basis account, which the pair replays as booked', async () => {
      const tx = makeTransaction({ merchant_name: 'Upwork', amount: -1000, date: '2026-09-01' })
      const booked = reconcileRcBasisWithCostLines(
        buildMappingResultFromTemplate({ ...getTemplateById('it_saas_non_eu')!, debit_account: '4531' }, tx, 'aktiebolag'),
        new Map(),
      )
      expect(booked.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])
      const { supabase, inserted } = recordingClient()
      await upsertCounterpartyTemplate(supabase, 'company-1', tx, booked, 'user_approved')
      expect(inserted).toHaveLength(1)
      expect(inserted[0]).toMatchObject({ debit_account: '4531', vat_treatment: 'reverse_charge' })
    })

    it('learns a purchase on an account whose momskod reports ruta 20-24, and replays it without a basis pair (crm#1096)', async () => {
      const chart = chartOf({ '6540': 'reverse_charge_eu_services' })
      const tx = makeTransaction({ merchant_name: 'Google Play', amount: -250, date: '2026-09-01' })
      const category = buildMappingResultFromCategory(
        'expense_software', tx, true, 'aktiebolag', 'reverse_charge', null, null, 'eu_services',
      )
      category.debit_account = '6540' // account_override
      const booked = reconcileRcBasisWithCostLines(category, chart)
      expect(booked.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614'])

      const { supabase, inserted } = recordingClient()
      await upsertCounterpartyTemplate(supabase, 'company-1', tx, booked, 'user_approved')
      expect(inserted).toHaveLength(1)
      expect(inserted[0]).toMatchObject({ debit_account: '6540', vat_treatment: 'reverse_charge' })

      const template = makeCategorizationTemplate({
        debit_account: '6540',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
      })
      const next = reconcileRcBasisWithCostLines(
        buildMappingResultFromCounterpartyTemplate(
          { template, matchMethod: 'exact_alias', confidence: 0.8 },
          makeTransaction({ merchant_name: 'Google Play', amount: -250 }),
          'aktiebolag',
        ),
        chart,
      )
      expect(next.vat_lines.map((l) => l.account_number)).toEqual(booked.vat_lines.map((l) => l.account_number))
    })

    it('learns a purchase self-assessed at its account\'s 12 %, and replays it the same way (crm#1096)', async () => {
      const chart = chartOf({ '4057': ['reverse_charge_eu_goods', 0.12] })
      const tx = makeTransaction({ merchant_name: 'Livsmedel EU', amount: -1000, date: '2026-09-01' })
      const category = buildMappingResultFromCategory('expense_software', tx, true, 'aktiebolag', 'reverse_charge')
      category.debit_account = '4057' // account_override
      const booked = reconcileRcBasisWithCostLines(category, chart)
      const shape = (lines: typeof booked.vat_lines) => lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
      expect(shape(booked.vat_lines)).toEqual([
        ['2645', 120, 0],
        ['2624', 0, 120],
      ])

      const { supabase, inserted } = recordingClient()
      await upsertCounterpartyTemplate(supabase, 'company-1', tx, booked, 'user_approved')
      expect(inserted).toHaveLength(1)
      expect(inserted[0]).toMatchObject({ debit_account: '4057', vat_treatment: 'reverse_charge' })

      const template = makeCategorizationTemplate({ debit_account: '4057', credit_account: '1930', vat_treatment: 'reverse_charge' })
      const next = reconcileRcBasisWithCostLines(
        buildMappingResultFromCounterpartyTemplate(
          { template, matchMethod: 'exact_alias', confidence: 0.8 },
          makeTransaction({ merchant_name: 'Livsmedel EU', amount: -1000 }),
          'aktiebolag',
        ),
        chart,
      )
      expect(shape(next.vat_lines)).toEqual(shape(booked.vat_lines))
    })

    it('books a second Supabase row on 4531 (ruta 22) too: the template the first booking teaches, which outranks the catalog, keeps the box (crm#1028)', async () => {
      const row = (date: string) =>
        makeTransaction({ description: 'SUPABASE', original_description: 'SUPABASE', merchant_name: null, amount: -250, date })
      const bookFromCatalog = (tx: ReturnType<typeof row>) =>
        buildMappingResultFromTemplate(findMatchingTemplates(tx, 'aktiebolag')[0]!.template, tx, 'aktiebolag')

      const first = row('2026-09-01')
      const firstBooking = bookFromCatalog(first)
      expect(firstBooking.template_id).toBe('it_saas_non_eu')
      const { supabase, inserted, updated } = recordingClient()
      await upsertCounterpartyTemplate(supabase, 'company-1', first, firstBooking, 'user_approved')
      expect(inserted).toHaveLength(1)
      expect(updated).toEqual([])

      const secondBooking = buildMappingResultFromCounterpartyTemplate(
        { template: makeCategorizationTemplate(inserted[0] as Partial<CategorizationTemplate>), matchMethod: 'exact_alias', confidence: 0.45 },
        row('2026-10-01'),
        'aktiebolag',
      )
      expect(secondBooking.debit_account).toBe('5420')
      expect(secondBooking.vat_lines.map((l) => l.account_number)).toEqual(['2645', '2614', '4531', '4598'])
    })

    it('mirrors the basis pair too for a refund against a reverse-charge template on a cost account', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6540',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.8 }
      const tx = makeTransaction({ amount: 1000 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'aktiebolag')

      expect(result.direction_mismatch).toBe(true)
      expect(result.vat_lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['2645', 0, 250],
        ['2614', 250, 0],
        ['4535', 0, 1000],
        ['4598', 1000, 0],
      ])
      const lines = buildTransactionEntryLines(tx, result)
      const debits = roundOre(lines.reduce((s, l) => s + l.debit_amount, 0))
      const credits = roundOre(lines.reduce((s, l) => s + l.credit_amount, 0))
      expect(debits).toBe(credits)
      expect(lines.find((l) => l.account_number === '6540')?.credit_amount).toBe(1000)
    })

    it('a non-registered company books a learned 25 % template gross with no ingående moms', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
        vat_treatment: 'standard_25',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({ amount: -1250 })

      const registered = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma', true)
      expect(registered).toEqual(buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma'))
      expect(registered.vat_lines).toHaveLength(1)

      const notRegistered = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma', false)
      expect(notRegistered.debit_account).toBe('6200')
      expect(notRegistered.vat_lines).toEqual([])
    })

    it('a non-registered company keeps a learned reverse-charge pair', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6540',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.8 }
      const tx = makeTransaction({ amount: -5000 })

      expect(buildMappingResultFromCounterpartyTemplate(match, tx, 'aktiebolag', false).vat_lines).toEqual(
        buildMappingResultFromCounterpartyTemplate(match, tx, 'aktiebolag').vat_lines,
      )
    })

    it('a non-registered company drops the VAT line of a learned multi-line pattern and books the business line gross', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
        vat_treatment: 'standard_25',
        line_pattern: [
          { type: 'business', account: '6200', side: 'debit', ratio: 1 },
          { type: 'vat', account: '2641', side: 'debit', vat_rate: 0.25 },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({ amount: -1250 })

      const registered = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma', true)
      expect(registered.all_lines_complete).toBe(true)
      expect(registered.vat_lines).toEqual([
        expect.objectContaining({ account_number: '2641', debit_amount: 250 }),
        expect.objectContaining({ account_number: '6200', debit_amount: 1000 }),
      ])

      const notRegistered = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma', false)
      expect(notRegistered.all_lines_complete).toBe(true)
      expect(notRegistered.vat_lines).toEqual([
        expect.objectContaining({ account_number: '6200', debit_amount: 1250 }),
      ])
    })

    it('books utgående moms for an income transaction on a pair learned from sales (crm#1632)', () => {
      const template = makeCategorizationTemplate({
        debit_account: '1930',
        credit_account: '3001',
        vat_treatment: 'standard_25',
        vat_account: '2611',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.8 }
      const tx = makeTransaction({ amount: 10000 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.vat_lines).toEqual([
        expect.objectContaining({ account_number: '2611', debit_amount: 0, credit_amount: 2000 }),
      ])
    })

    it('detects private accounts', () => {
      const template = makeCategorizationTemplate({
        debit_account: '2013',
        credit_account: '1930',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.8 }
      const tx = makeTransaction({ amount: -500 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.default_private).toBe(true)
    })
  })

  // ── Upsert ─────────────────────────────────────────────────

  describe('upsertCounterpartyTemplate', () => {
    const mappingResult = {
      rule: null,
      debit_account: '5410',
      credit_account: '1930',
      risk_level: 'NONE' as const,
      confidence: 0.9,
      requires_review: false,
      default_private: false,
      vat_lines: [],
      description: 'Test',
    }

    it('inserts new template for unknown counterparty', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const tx = makeTransaction({ merchant_name: 'New Company AB', date: '2024-06-15' })

      enqueue({ data: null }) // No existing template
      enqueue({ data: null }) // Insert succeeds

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'user_approved'
      )

      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })

    it('learns the key from the immutable bank original, not the stripped working title', async () => {
      // Learning and lookup must derive the key from the same string
      // (original_description), or the ingest-time phrase strip would fork
      // template identities by era. Tailored mock: the shared queued mock
      // does not capture insert payloads.
      const inserted: Record<string, unknown>[] = []
      const chain = {
        select: () => chain,
        eq: () => chain,
        contains: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => ({ data: null, error: null }),
        insert: async (payload: Record<string, unknown>) => {
          inserted.push(payload)
          return { error: null }
        },
      }
      const supabase = { from: () => chain }
      const tx = makeTransaction({
        merchant_name: null,
        description: 'SPOTIFY AB',
        original_description: 'SPOTIFY AB Kortköp',
        date: '2024-06-15',
      })

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'auto_learned'
      )

      expect(inserted).toHaveLength(1)
      expect(inserted[0].counterparty_name).toBe(normalizeCounterpartyName('SPOTIFY AB Kortköp'))
      expect(inserted[0].counterparty_aliases).toEqual(['spotify ab kortköp'])
    })

    it('does not throw on insert error', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const tx = makeTransaction({ merchant_name: 'New Company AB' })

      enqueue({ data: null }) // No existing template by name
      enqueue({ data: null }) // nor by alias
      enqueue({ error: { message: 'constraint violation' } })

      // Should not throw
      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'user_approved'
      )
    })

    it('updates existing template on re-approval', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const existing = makeCategorizationTemplate({
        debit_account: '5410',
        credit_account: '1930',
        occurrence_count: 3,
        counterparty_aliases: ['ica maxi'],
      })
      const tx = makeTransaction({ merchant_name: 'ICA Maxi', date: '2024-07-01' })

      enqueue({ data: existing }) // Existing found
      enqueue({ data: null }) // Update succeeds

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'user_approved'
      )

      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })

    it('resets occurrence_count on correction', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const existing = makeCategorizationTemplate({
        debit_account: '6200', // Different from mappingResult's 5410
        credit_account: '1930',
        occurrence_count: 10,
        confidence: 0.85,
      })
      const tx = makeTransaction({ merchant_name: 'Telia Sverige AB', date: '2024-07-01' })

      enqueue({ data: existing }) // Existing found (different accounts = correction)
      enqueue({ data: null }) // Update succeeds

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'user_approved'
      )

      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })

    it('skips upsert for transactions without merchant name', async () => {
      const { supabase } = createQueuedMockSupabase()
      const tx = makeTransaction({ merchant_name: null, description: '', original_description: null })

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'user_approved'
      )

      expect(supabase.from).not.toHaveBeenCalled()
    })

    it('learns nothing from a line that names no counterparty ("INTERNET BET 4")', async () => {
      const { supabase } = createQueuedMockSupabase()
      const tx = makeTransaction({ merchant_name: null, description: 'INTERNET BET 4', original_description: 'INTERNET BET 4' })

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'user_approved'
      )

      expect(supabase.from).not.toHaveBeenCalled()
    })

    it('learns nothing from a row the bank sent no text for (the feed stored FALLBACK_DESCRIPTION)', async () => {
      const { supabase } = createQueuedMockSupabase()
      const tx = makeTransaction({
        merchant_name: null,
        description: FALLBACK_DESCRIPTION,
        original_description: FALLBACK_DESCRIPTION,
      })
      // An own-account transfer, the booking that taught every later row without text.
      const transfer = { ...mappingResult, debit_account: '1930', credit_account: '1931' }

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, transfer, 'user_approved'
      )

      expect(supabase.from).not.toHaveBeenCalled()
    })

    it('still learns a row whose text names its counterparty', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const tx = makeTransaction({ merchant_name: null, description: 'Telia Sverige AB', original_description: 'Telia Sverige AB' })

      enqueue({ data: null }) // No existing template
      enqueue({ data: null }) // Insert succeeds

      await upsertCounterpartyTemplate(
        supabase as never, 'user-1', tx, mappingResult, 'user_approved'
      )

      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })

    // accounted#36: the bank abbreviates the party, so its text shares no
    // first name word with the template's key and the token tier cannot
    // match it. A booking on the template is what ties the two.
    describe('a row booked on a counterpart template (accounted#36)', () => {
      const hosting = makeCategorizationTemplate({
        id: 'tmpl-hosting',
        counterparty_name: 'levfakt nordisk hosting',
        counterparty_aliases: ['levfakt nordisk hosting (1467)'],
        debit_account: '5410',
        credit_account: '1930',
        occurrence_count: 5,
        confidence: calculateConfidence(5),
        source: 'sie_import',
      })
      const abbreviated = () => makeTransaction({
        merchant_name: null,
        description: 'NH HOSTING',
        original_description: 'NH HOSTING',
        date: '2026-09-22',
      })

      /** Answers the learner's reads from `rows`; captures its writes. */
      function learnerMock(rows: CategorizationTemplate[], failsRead?: (filters: Record<string, unknown>) => boolean) {
        const updates: { id: unknown; payload: Record<string, unknown> }[] = []
        const inserts: Record<string, unknown>[] = []
        const reads: Record<string, unknown>[] = []
        const from = vi.fn(() => {
          const filters: Record<string, unknown> = {}
          const chain = {
            select: () => chain,
            eq: (column: string, value: unknown) => {
              filters[column] = value
              return chain
            },
            contains: (column: string, value: unknown[]) => {
              filters[`${column}@>`] = value
              return chain
            },
            order: () => chain,
            limit: () => chain,
            maybeSingle: async () => {
              reads.push({ ...filters })
              if (failsRead?.(filters)) {
                return { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
              }
              const hit = rows.find((t) =>
                (filters.id === undefined || t.id === filters.id) &&
                (filters.company_id === undefined || t.company_id === filters.company_id) &&
                (filters.is_active === undefined || t.is_active === filters.is_active) &&
                (filters.counterparty_name === undefined || t.counterparty_name === filters.counterparty_name) &&
                (filters['counterparty_aliases@>'] === undefined ||
                  (filters['counterparty_aliases@>'] as string[]).every((a) => (t.counterparty_aliases ?? []).includes(a))),
              )
              return { data: hit ?? null, error: null }
            },
            insert: async (payload: Record<string, unknown>) => {
              inserts.push(payload)
              return { error: null }
            },
            update: (payload: Record<string, unknown>) => ({
              eq: async (_column: string, id: unknown) => {
                updates.push({ id, payload })
                return { error: null }
              },
            }),
          }
          return chain
        })
        return { supabase: { from }, updates, inserts, reads }
      }

      it('adds the row\'s key to the template\'s aliases and counts the booking there', async () => {
        const { supabase, updates, inserts } = learnerMock([hosting])

        await upsertCounterpartyTemplate(
          supabase as never, hosting.company_id, abbreviated(), mappingResult, 'user_approved',
          { bookedOnTemplateId: hosting.id },
        )

        expect(inserts).toEqual([])
        expect(updates).toHaveLength(1)
        expect(updates[0].id).toBe(hosting.id)
        expect(updates[0].payload).toMatchObject({
          occurrence_count: 6,
          confidence: calculateConfidence(6),
          source: 'user_approved',
          counterparty_aliases: ['levfakt nordisk hosting (1467)', 'nh hosting'],
        })
        // A re-approval: the template's accounts are not rewritten.
        expect(updates[0].payload).not.toHaveProperty('debit_account')
      })

      it('then proposes the template for the next row with that text, by name', async () => {
        const before = createQueuedMockSupabase()
        before.enqueue({ data: [hosting] })
        expect(await findCounterpartyTemplate(before.supabase as never, hosting.company_id, abbreviated())).toBeNull()

        const { supabase, updates } = learnerMock([hosting])
        await upsertCounterpartyTemplate(
          supabase as never, hosting.company_id, abbreviated(), mappingResult, 'user_approved',
          { bookedOnTemplateId: hosting.id },
        )
        const learned = { ...hosting, ...updates[0].payload } as CategorizationTemplate

        const after = createQueuedMockSupabase()
        after.enqueue({ data: [learned] })
        const next = makeTransaction({ merchant_name: null, description: 'NH HOSTING 4471', original_description: 'NH HOSTING 4471' })
        const match = await findCounterpartyTemplate(after.supabase as never, hosting.company_id, next)

        expect(match?.template.id).toBe(hosting.id)
        expect(match?.matchMethod).toBe('exact_normalized')
      })

      it('accepts the row\'s own bank ledger as the same pair', async () => {
        const { supabase, updates, inserts } = learnerMock([hosting])

        await upsertCounterpartyTemplate(
          supabase as never, hosting.company_id, abbreviated(),
          { ...mappingResult, credit_account: '1931' }, 'user_approved',
          { bookedOnTemplateId: hosting.id },
        )

        expect(inserts).toEqual([])
        expect(updates.map((u) => u.id)).toEqual([hosting.id])
      })

      it('booked otherwise, learns under the row\'s own key and leaves the template alone', async () => {
        const { supabase, updates, inserts } = learnerMock([hosting])

        await upsertCounterpartyTemplate(
          supabase as never, hosting.company_id, abbreviated(),
          { ...mappingResult, debit_account: '6540' }, 'user_approved',
          { bookedOnTemplateId: hosting.id },
        )

        expect(updates).toEqual([])
        expect(inserts).toHaveLength(1)
        expect(inserts[0]).toMatchObject({ counterparty_name: 'nh hosting', counterparty_aliases: ['nh hosting'], debit_account: '6540' })
      })

      it('a key another template already holds stays with that template', async () => {
        const owner = makeCategorizationTemplate({
          id: 'tmpl-owner',
          counterparty_name: 'nh hosting',
          counterparty_aliases: ['nh hosting'],
          debit_account: '5410',
          credit_account: '1930',
          occurrence_count: 2,
        })
        const { supabase, updates, inserts, reads } = learnerMock([hosting, owner])

        await upsertCounterpartyTemplate(
          supabase as never, hosting.company_id, abbreviated(), mappingResult, 'user_approved',
          { bookedOnTemplateId: hosting.id },
        )

        expect(inserts).toEqual([])
        expect(updates.map((u) => u.id)).toEqual(['tmpl-owner'])
        expect(reads.some((r) => r.id === hosting.id)).toBe(false)
      })

      it('a template that is gone or inactive teaches nothing: the row learns under its own key', async () => {
        const { supabase, updates, inserts } = learnerMock([{ ...hosting, is_active: false }])

        await upsertCounterpartyTemplate(
          supabase as never, hosting.company_id, abbreviated(), mappingResult, 'user_approved',
          { bookedOnTemplateId: hosting.id },
        )

        expect(updates).toEqual([])
        expect(inserts).toHaveLength(1)
        expect(inserts[0].counterparty_name).toBe('nh hosting')
      })

      // A failed read is not "no template": read as one, the row would start a
      // second template under its own key.
      it('learns nothing when the template named by the booking cannot be read', async () => {
        const { supabase, updates, inserts } = learnerMock([hosting], (filters) => filters.id === hosting.id)

        await expect(
          upsertCounterpartyTemplate(
            supabase as never, hosting.company_id, abbreviated(), mappingResult, 'user_approved',
            { bookedOnTemplateId: hosting.id },
          ),
        ).rejects.toThrow(/statement timeout/)

        expect(updates).toEqual([])
        expect(inserts).toEqual([])
      })

      it('learns nothing when the row\'s own key cannot be read', async () => {
        const { supabase, updates, inserts } = learnerMock([], (filters) => filters.counterparty_name !== undefined)

        await expect(
          upsertCounterpartyTemplate(supabase as never, hosting.company_id, abbreviated(), mappingResult, 'user_approved'),
        ).rejects.toThrow(/statement timeout/)

        expect(updates).toEqual([])
        expect(inserts).toEqual([])
      })

      it('a template picked by id that cannot be read is a failure, not a missing template', async () => {
        const { supabase } = learnerMock([hosting], () => true)

        await expect(loadCounterpartyTemplateMatch(supabase as never, hosting.company_id, hosting.id)).rejects.toThrow(
          /statement timeout/,
        )
      })

      it('without a template named by the booking, nothing changes: a new template under the row\'s key', async () => {
        const { supabase, updates, inserts, reads } = learnerMock([hosting])

        await upsertCounterpartyTemplate(
          supabase as never, hosting.company_id, abbreviated(), mappingResult, 'user_approved',
        )

        expect(updates).toEqual([])
        expect(inserts).toHaveLength(1)
        expect(inserts[0].counterparty_name).toBe('nh hosting')
        expect(reads.some((r) => r.id !== undefined)).toBe(false)
      })
    })
  })

  // ── Source Priority ──────────────────────────────────────────

  describe('resolveSource', () => {
    it('sie_import does not downgrade user_approved', () => {
      expect(resolveSource('user_approved', 'sie_import')).toBe('user_approved')
    })

    it('user_approved upgrades auto_learned', () => {
      expect(resolveSource('auto_learned', 'user_approved')).toBe('user_approved')
    })

    it('sie_import upgrades auto_learned', () => {
      expect(resolveSource('auto_learned', 'sie_import')).toBe('sie_import')
    })

    it('auto_learned does not upgrade sie_import', () => {
      expect(resolveSource('sie_import', 'auto_learned')).toBe('sie_import')
    })

    it('same source returns same source', () => {
      expect(resolveSource('user_approved', 'user_approved')).toBe('user_approved')
      expect(resolveSource('sie_import', 'sie_import')).toBe('sie_import')
    })
  })

  // ── insertOrUpdateTemplate ───────────────────────────────────

  describe('insertOrUpdateTemplate', () => {
    const baseParams: TemplateUpsertParams = {
      counterpartyName: 'telia',
      aliases: ['telia sverige ab'],
      debitAccount: '6200',
      creditAccount: '1930',
      vatTreatment: 'standard_25',
      vatAccount: '2641',
      category: null,
      occurrenceCount: 1,
      confidence: 0.45,
      lastSeenDate: '2024-06-15',
      source: 'sie_import',
    }

    it('inserts new template when existingTemplate is null', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: null }) // insert

      await insertOrUpdateTemplate(supabase as never, 'user-1', baseParams, null)

      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })

    it('counts the approval on the row a parallel booking inserted first (23505)', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      const raced = makeCategorizationTemplate({
        counterparty_name: 'telia',
        debit_account: '6200',
        credit_account: '1930',
        occurrence_count: 1,
        source: 'user_approved',
      })
      enqueue({ data: null }) // lookup by name: nothing yet
      enqueue({ data: null }) // lookup by alias: nothing yet
      enqueue({ error: { code: '23505', message: 'duplicate key value violates unique constraint' } }) // insert lost the race
      enqueue({ data: raced }) // lookup by name: the parallel booking's row
      enqueue({ data: null }) // re-approval update

      const written = await insertOrUpdateTemplate(supabase as never, 'company-1', { ...baseParams, source: 'user_approved' })

      expect(written).toBe(true)
      expect(findCalls('categorization_templates', 'insert')).toHaveLength(1)
      const updates = findCalls('categorization_templates', 'update')
      expect(updates).toHaveLength(1)
      expect(updates[0][0]).toMatchObject({ occurrence_count: 2 })
    })

    it('uses pre-fetched template without DB lookup', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const existing = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
        occurrence_count: 5,
        source: 'auto_learned',
      })

      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'user-1', baseParams, existing)

      // Should NOT have queried for existing: only the update call
      // The from() call count indicates no select was made before update
      expect(supabase.from).toHaveBeenCalledTimes(1)
    })

    it('accumulates occurrence count on re-approval', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const existing = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
        occurrence_count: 5,
      })

      enqueue({ data: null }) // update

      const params = { ...baseParams, occurrenceCount: 10 }
      await insertOrUpdateTemplate(supabase as never, 'user-1', params, existing)

      // Verify supabase.from was called (update happened)
      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })

    it('respects source priority: sie_import does not overwrite user_approved', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const existing = makeCategorizationTemplate({
        debit_account: '5410', // Different accounts = correction
        credit_account: '1930',
        source: 'user_approved',
      })

      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'user-1', baseParams, existing)

      // The source should remain user_approved (not downgraded to sie_import)
      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })

    it('does DB lookup by name, then by alias, when existingTemplate is undefined', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: null }) // select by name returns null
      enqueue({ data: null }) // select by alias returns null
      enqueue({ data: null }) // insert

      await insertOrUpdateTemplate(supabase as never, 'user-1', baseParams)

      // Three calls: select by name + select by alias + insert
      expect(supabase.from).toHaveBeenCalledTimes(3)
    })

    it('re-approval lands on a renamed template through its alias, not as a new row', async () => {
      // A user rename moves the bank-derived key into counterparty_aliases.
      // The learn path derives its key from the bank description, so without
      // the alias leg every later approval would insert a duplicate.
      const { supabase, enqueue, findCall, calls } = createQueuedMockSupabase()
      const renamed = makeCategorizationTemplate({
        id: 'renamed-1',
        counterparty_name: 'spotify',
        counterparty_aliases: ['spotify ab stockholm 4471 kortköp', 'spotify ab stockholm 4471'],
        debit_account: '6200',
        credit_account: '1930',
        occurrence_count: 5,
      })
      enqueue({ data: null }) // select by name: nothing under the old key
      enqueue({ data: renamed }) // select by alias: the renamed row
      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'user-1', {
        ...baseParams,
        counterpartyName: 'spotify ab stockholm 4471',
      })

      const aliasFilter = findCall('categorization_templates', 'contains')
      expect(aliasFilter).toEqual(['counterparty_aliases', ['spotify ab stockholm 4471']])
      expect(calls.some((c) => c.method === 'insert')).toBe(false)
      const payload = findCall('categorization_templates', 'update')?.[0] as { occurrence_count: number }
      expect(payload.occurrence_count).toBe(6)
    })

    // crm#1046: which of the company's cash ledgers the money settled on is a
    // fact of the transaction (applySettlementAccount books the bank leg on the
    // transaction's own ledger), not something the template learns.
    it('treats the same fee booked from another own cash account as a re-approval, not a correction', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      const learnedOnGbp = makeCategorizationTemplate({
        debit_account: '6570',
        credit_account: '1934',
        occurrence_count: 6,
        corrections: 0,
      })
      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '6570',
        creditAccount: '1932',
        occurrenceCount: 1,
        source: 'user_approved',
      }, learnedOnGbp)

      const payload = findCall('categorization_templates', 'update')?.[0] as Record<string, unknown>
      expect(payload.occurrence_count).toBe(7)
      expect(payload).not.toHaveProperty('corrections')
      expect(payload).not.toHaveProperty('credit_account')
    })

    it('treats an income booked into another own cash account as a re-approval', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      const learned = makeCategorizationTemplate({ debit_account: '1934', credit_account: '3044', occurrence_count: 2 })
      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '1932',
        creditAccount: '3044',
        occurrenceCount: 1,
      }, learned)

      const payload = findCall('categorization_templates', 'update')?.[0] as Record<string, unknown>
      expect(payload.occurrence_count).toBe(3)
      expect(payload).not.toHaveProperty('debit_account')
    })

    it('still counts a changed business account as a correction', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      const learned = makeCategorizationTemplate({ debit_account: '6570', credit_account: '1934', occurrence_count: 6, corrections: 0 })
      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '6991',
        creditAccount: '1932',
        occurrenceCount: 1,
      }, learned)

      const payload = findCall('categorization_templates', 'update')?.[0] as Record<string, unknown>
      expect(payload.debit_account).toBe('6991')
      expect(payload.corrections).toBe(1)
    })

    it('takes a rule that booked on its own back to proposing when a booking corrects it', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      const auto = makeCategorizationTemplate({ debit_account: '6570', credit_account: '1934', occurrence_count: 9, corrections: 0, mode: 'auto' })
      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '6991',
        creditAccount: '1934',
        occurrenceCount: 1,
      }, auto)

      const payload = findCall('categorization_templates', 'update')?.[0] as Record<string, unknown>
      expect(payload.debit_account).toBe('6991')
      expect(payload.mode).toBe('propose')
    })

    it('leaves the mode of a rule that only proposed alone on a correction, and of one on auto on a re-approval', async () => {
      const corrected = createQueuedMockSupabase()
      corrected.enqueue({ data: null })
      await insertOrUpdateTemplate(corrected.supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '6991',
        creditAccount: '1934',
        occurrenceCount: 1,
      }, makeCategorizationTemplate({ debit_account: '6570', credit_account: '1934', occurrence_count: 9, corrections: 0, mode: 'propose' }))
      // As sent: an undefined field is no field in the write.
      expect(JSON.parse(JSON.stringify(corrected.findCall('categorization_templates', 'update')?.[0]))).not.toHaveProperty('mode')

      const again = createQueuedMockSupabase()
      again.enqueue({ data: null })
      await insertOrUpdateTemplate(again.supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '6570',
        creditAccount: '1934',
        occurrenceCount: 1,
      }, makeCategorizationTemplate({ debit_account: '6570', credit_account: '1934', occurrence_count: 9, corrections: 0, mode: 'auto' }))
      expect(again.findCall('categorization_templates', 'update')?.[0]).not.toHaveProperty('mode')
    })

    it('still counts a changed money leg that is not a cash ledger (2440 to 1932) as a correction', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      const learned = makeCategorizationTemplate({ debit_account: '6570', credit_account: '2440', occurrence_count: 6, corrections: 0 })
      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '6570',
        creditAccount: '1932',
        occurrenceCount: 1,
      }, learned)

      const payload = findCall('categorization_templates', 'update')?.[0] as Record<string, unknown>
      expect(payload.credit_account).toBe('1932')
      expect(payload.corrections).toBe(1)
    })

    it('compares an own-account transfer pair as stored: another counter account is a correction', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      const learned = makeCategorizationTemplate({ debit_account: '1934', credit_account: '1932', occurrence_count: 3, corrections: 0 })
      enqueue({ data: null }) // update

      await insertOrUpdateTemplate(supabase as never, 'company-1', {
        ...baseParams,
        debitAccount: '1935',
        creditAccount: '1932',
        occurrenceCount: 1,
        vatTreatment: null,
        vatAccount: null,
      }, learned)

      const payload = findCall('categorization_templates', 'update')?.[0] as Record<string, unknown>
      expect(payload.debit_account).toBe('1935')
      expect(payload.corrections).toBe(1)
    })
  })

  // ── findCounterpartyTemplate after a rename ──────────────────

  describe('findCounterpartyTemplate after a user rename', () => {
    it('still proposes a template renamed to a label for a new bank-line variant of the merchant', async () => {
      // Learned from "Kortköp 260612 SPOTIFY AB" (key "spotify"), then renamed
      // to "Musik" by the user: the old key sits in aliases. Next month's line
      // carries a new date, so the raw-descriptor alias tier misses; the
      // normalized-name tier must resolve through the alias instead.
      const { supabase, enqueue } = createQueuedMockSupabase()
      const renamed = makeCategorizationTemplate({
        id: 'renamed-1',
        counterparty_name: 'musik',
        counterparty_aliases: ['kortköp 260612 spotify ab', 'spotify'],
        occurrence_count: 2,
        confidence: 0.6,
      })
      enqueue({ data: [renamed] })

      const tx = makeTransaction({
        merchant_name: null,
        original_description: 'Kortköp 260705 SPOTIFY AB',
        description: 'Kortköp 260705 SPOTIFY AB',
      })
      const match = await findCounterpartyTemplate(supabase as never, 'company-1', tx)

      expect(match?.template.id).toBe('renamed-1')
      expect(match?.matchMethod).toBe('exact_normalized')
    })

    it('a real counterparty_name beats another template carrying the same string as alias', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const owner = makeCategorizationTemplate({
        id: 'owner',
        counterparty_name: 'spotify',
        counterparty_aliases: [],
        occurrence_count: 4,
      })
      const other = makeCategorizationTemplate({
        id: 'other',
        counterparty_name: 'musik',
        counterparty_aliases: ['spotify'],
        occurrence_count: 9,
      })
      enqueue({ data: [other, owner] })

      const tx = makeTransaction({
        merchant_name: null,
        original_description: 'Kortköp 260705 SPOTIFY AB',
        description: 'Kortköp 260705 SPOTIFY AB',
      })
      const match = await findCounterpartyTemplate(supabase as never, 'company-1', tx)

      expect(match?.template.id).toBe('owner')
    })

    it('a bank line that is exactly a canonical name resolves to its owner, not to a row holding it as alias', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const owner = makeCategorizationTemplate({
        id: 'owner',
        counterparty_name: 'spotify',
        counterparty_aliases: [],
        occurrence_count: 4,
      })
      const other = makeCategorizationTemplate({
        id: 'other',
        counterparty_name: 'musik',
        counterparty_aliases: ['spotify'],
        occurrence_count: 9,
      })
      enqueue({ data: [other, owner] })

      const tx = makeTransaction({ merchant_name: 'spotify', original_description: 'spotify', description: 'spotify' })
      const match = await findCounterpartyTemplate(supabase as never, 'company-1', tx)

      expect(match?.template.id).toBe('owner')
    })
  })

  // ── populateTemplatesFromSieVouchers ─────────────────────────

  describe('populateTemplatesFromSieVouchers', () => {
    it('returns 0 for empty vouchers', async () => {
      const { supabase } = createMockSupabase()
      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', [])
      expect(result).toBe(0)
    })

    it('groups vouchers by normalized description', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const vouchers = [
        makeSIEVoucher({ description: 'Telia Sverige AB', number: 1 }),
        makeSIEVoucher({ description: 'TELIA SVERIGE', number: 2 }),
        makeSIEVoucher({ description: 'telia sverige ab', number: 3 }),
      ]

      enqueue({ data: [] }) // pre-fetch existing templates
      enqueue({ data: null }) // insert

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(1)
    })

    it('skips groups with fewer than 2 occurrences', async () => {
      const { supabase } = createQueuedMockSupabase()
      const vouchers = [
        makeSIEVoucher({ description: 'Telia', number: 1 }),
      ]

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(0)
    })

    it('learns nothing from vouchers with class 9 lines, whose motkonto is on another voucher', async () => {
      const { supabase } = createQueuedMockSupabase()
      const vouchers = [1, 2, 3].map((number) => makeSIEVoucher({ description: 'Telia', number,
        lines: [{ account: '1930', amount: -1700 }, { account: '4010', amount: 1000 }, { account: '9010', amount: 700 }] }))
      expect(await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)).toBe(0)
    })

    it('accepts groups with sufficient dominance (75% > 60%)', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const vouchers = [
        makeSIEVoucher({ description: 'Telia', number: 1, lines: [{ account: '1930', amount: -1000 }, { account: '6212', amount: 1000 }] }),
        makeSIEVoucher({ description: 'Telia', number: 2, lines: [{ account: '1930', amount: -1000 }, { account: '6212', amount: 1000 }] }),
        makeSIEVoucher({ description: 'Telia', number: 3, lines: [{ account: '1930', amount: -1000 }, { account: '6212', amount: 1000 }] }),
        makeSIEVoucher({ description: 'Telia', number: 4, lines: [{ account: '1930', amount: -1000 }, { account: '6230', amount: 1000 }] }),
      ]

      enqueue({ data: [] }) // pre-fetch
      enqueue({ data: null }) // insert

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(1)
    })

    it('rejects groups with insufficient dominance (50% < 60%)', async () => {
      const { supabase } = createQueuedMockSupabase()
      const vouchers = [
        makeSIEVoucher({ description: 'Telia', number: 1, lines: [{ account: '1930', amount: -1000 }, { account: '6212', amount: 1000 }] }),
        makeSIEVoucher({ description: 'Telia', number: 2, lines: [{ account: '1930', amount: -1000 }, { account: '6212', amount: 1000 }] }),
        makeSIEVoucher({ description: 'Telia', number: 3, lines: [{ account: '1930', amount: -1000 }, { account: '6230', amount: 1000 }] }),
        makeSIEVoucher({ description: 'Telia', number: 4, lines: [{ account: '1930', amount: -1000 }, { account: '6230', amount: 1000 }] }),
      ]

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(0)
    })

    it('skips descriptions in skip set', async () => {
      const { supabase } = createQueuedMockSupabase()
      const vouchers = [
        makeSIEVoucher({ description: 'Lön', number: 1 }),
        makeSIEVoucher({ description: 'Lön', number: 2 }),
        makeSIEVoucher({ description: 'Lön', number: 3 }),
      ]

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(0)
    })

    it('skips split bookings with more than 5 business accounts', async () => {
      const { supabase } = createQueuedMockSupabase()
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Complex booking',
          number: i + 1,
          lines: [
            { account: '1930', amount: -6000 },
            { account: '6200', amount: 1000 },
            { account: '6210', amount: 1000 },
            { account: '6220', amount: 1000 },
            { account: '6230', amount: 1000 },
            { account: '6240', amount: 1000 },
            { account: '6250', amount: 1000 },
          ],
        })
      )

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(0)
    })

    it('extracts VAT treatment from 2641 line', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Kontorsmaterial AB',
          number: i + 1,
          lines: [
            { account: '1930', amount: -1250 },
            { account: '6100', amount: 1000 },
            { account: '2641', amount: 250 },
          ],
        })
      )

      enqueue({ data: [] }) // pre-fetch
      enqueue({ data: null }) // insert

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(1)
    })

    it('filters out old vouchers beyond recency window', async () => {
      const { supabase } = createQueuedMockSupabase()
      const recentDate = new Date(2024, 5, 15)
      const oldDate = new Date(2021, 0, 1) // >24 months before recent

      const vouchers = [
        makeSIEVoucher({ description: 'Old Company', date: oldDate, number: 1 }),
        makeSIEVoucher({ description: 'Old Company', date: oldDate, number: 2 }),
        makeSIEVoucher({ description: 'Old Company', date: oldDate, number: 3 }),
        makeSIEVoucher({ description: 'Recent Company', date: recentDate, number: 4 }),
      ]

      // Only 1 recent voucher for "Recent Company" → below min count → 0 templates
      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(0)
    })

    it('computes SIE confidence formula correctly', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      // 40 occurrences, 38 dominant (95% dominance)
      const vouchers: ReturnType<typeof makeSIEVoucher>[] = []
      for (let i = 0; i < 38; i++) {
        vouchers.push(makeSIEVoucher({
          description: 'Telia',
          number: i + 1,
          lines: [{ account: '1930', amount: -1000 }, { account: '6212', amount: 1000 }],
        }))
      }
      for (let i = 0; i < 2; i++) {
        vouchers.push(makeSIEVoucher({
          description: 'Telia',
          number: 39 + i,
          lines: [{ account: '1930', amount: -1000 }, { account: '6230', amount: 1000 }],
        }))
      }

      enqueue({ data: [] }) // pre-fetch
      enqueue({ data: null }) // insert

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(1)
      // dominance = 38/40 = 0.95, confidence = 0.95 * (1 - 1/38) ≈ 0.925 → rounded to 0.92
    })

    it('recognizes 1510 (receivables) as settlement account', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Kund AB',
          number: i + 1,
          lines: [
            { account: '1510', amount: 10000 },
            { account: '3001', amount: -10000 },
          ],
        })
      )

      enqueue({ data: [] }) // pre-fetch
      enqueue({ data: null }) // insert

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(1)
    })

    it('recognizes 2890 (credit card) as settlement account', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Företaget AB',
          number: i + 1,
          lines: [
            { account: '2890', amount: -1000 },
            { account: '6200', amount: 1000 },
          ],
        })
      )

      enqueue({ data: [] }) // pre-fetch
      enqueue({ data: null }) // insert

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(1)
    })

    it('end-to-end: multiple counterparties, filters correctly', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const vouchers = [
        // Telia: 5 vouchers, all same pattern → should produce template
        ...Array.from({ length: 5 }, (_, i) =>
          makeSIEVoucher({
            description: 'Telia',
            number: i + 1,
            lines: [{ account: '1930', amount: -500 }, { account: '6212', amount: 500 }],
          })
        ),
        // ICA: 4 vouchers, all same pattern → should produce template
        ...Array.from({ length: 4 }, (_, i) =>
          makeSIEVoucher({
            description: 'ICA Maxi',
            number: 10 + i,
            lines: [{ account: '1930', amount: -200 }, { account: '4010', amount: 200 }],
          })
        ),
        // Rare: 1 voucher → below minimum, no template
        makeSIEVoucher({
          description: 'Rare Supplier',
          number: 20,
          lines: [{ account: '1930', amount: -100 }, { account: '6590', amount: 100 }],
        }),
      ]

      enqueue({ data: [] }) // pre-fetch
      enqueue({ data: null }) // insert 1
      enqueue({ data: null }) // insert 2

      const result = await populateTemplatesFromSieVouchers(supabase as never, 'user-1', vouchers)
      expect(result).toBe(2)
    })

    describe('a top-up, whose file holds the whole year', () => {
      const telia = (number: number, alreadyInBooks: boolean) => ({
        ...makeSIEVoucher({
          description: 'Telia',
          number,
          lines: [{ account: '1930', amount: -500 }, { account: '6212', amount: 500 }],
        }),
        alreadyInBooks,
      })
      const teliaTemplate = (overrides: Parameters<typeof makeCategorizationTemplate>[0] = {}) => makeCategorizationTemplate({
        counterparty_name: 'telia', debit_account: '6212', credit_account: '1930', vat_treatment: null, vat_account: null,
        occurrence_count: 11, source: 'sie_import', ...overrides,
      })

      it('counts the new vouchers only on a template that exists', async () => {
        const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
        enqueue({ data: [teliaTemplate()] }) // pre-fetch
        enqueue({ data: null }) // company_settings
        enqueue({ data: null }) // update

        const vouchers = [...Array.from({ length: 11 }, (_, i) => telia(i + 1, true)), telia(12, false)]
        expect(await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)).toBe(1)

        expect(findCalls('categorization_templates', 'update').map(([row]) => (row as { occurrence_count: number }).occurrence_count))
          .toEqual([12])
      })

      it('writes nothing for a counterparty with nothing new, so a person\'s correction stands', async () => {
        const { supabase, calls } = createQueuedMockSupabase()

        const vouchers = Array.from({ length: 11 }, (_, i) => telia(i + 1, true))
        expect(await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)).toBe(0)

        expect(calls).toEqual([])
      })

      it('learns a counterparty from its second voucher, though the first came another night', async () => {
        const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
        enqueue({ data: [] }) // pre-fetch
        enqueue({ data: null }) // company_settings
        enqueue({ data: null }) // insert

        expect(await populateTemplatesFromSieVouchers(supabase as never, 'company-1', [telia(1, true), telia(2, false)])).toBe(1)

        expect(findCalls('categorization_templates', 'insert').map(([row]) => (row as { occurrence_count: number }).occurrence_count))
          .toEqual([2])
      })
    })
  })
})

// ── dimensions propagation (PR7) ─────────────────────────────

describe('dimensions propagation (PR7)', () => {
  describe('buildMappingResultFromCounterpartyTemplate: multi-line pattern', () => {
    it('materialized business lines carry the pattern bag; VAT and tax lines stay untagged', () => {
      const template = makeCategorizationTemplate({
        debit_account: '5410',
        credit_account: '1930',
        line_pattern: [
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
          { account: '5410', type: 'business', side: 'debit', ratio: 0.8, dimensions: { '1': 'KS01' } },
          // Even a (bogus) bag on a tax entry must not materialize: only
          // business lines are tagged.
          { account: '2710', type: 'tax', side: 'debit', ratio: 0.2, dimensions: { '1': 'KS01' } },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({ amount: -1250 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.all_lines_complete).toBe(true)
      const business = result.vat_lines.find((l) => l.account_number === '5410')
      expect(business?.dimensions).toEqual({ '1': 'KS01' })
      expect(result.vat_lines.find((l) => l.account_number === '2641')?.dimensions).toBeUndefined()
      expect(result.vat_lines.find((l) => l.account_number === '2710')?.dimensions).toBeUndefined()
    })

    it('a pattern business line without a bag materializes untagged', () => {
      const template = makeCategorizationTemplate({
        debit_account: '5410',
        credit_account: '1930',
        line_pattern: [
          { account: '5410', type: 'business', side: 'debit', ratio: 1 },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({ amount: -1000 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.vat_lines.find((l) => l.account_number === '5410')?.dimensions).toBeUndefined()
    })

    it('marks the business lines, and only them, so an explicit bag knows where it belongs', () => {
      const template = makeCategorizationTemplate({
        debit_account: '5410',
        credit_account: '1930',
        line_pattern: [
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
          { account: '5410', type: 'business', side: 'debit', ratio: 0.3334 },
          { account: '6110', type: 'business', side: 'debit', ratio: 0.3334 },
          { account: '2710', type: 'tax', side: 'debit', ratio: 0.3334 },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      // Three 0.3334 ratios over-allocate, so a 3740 rounding line appears.
      const tx = makeTransaction({ amount: -125 })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      const marked = result.vat_lines.filter((l) => l.business_line).map((l) => l.account_number)
      expect(marked.sort()).toEqual(['5410', '6110'])
      expect(result.vat_lines.some((l) => l.account_number === '3740')).toBe(true)
    })

    it('an explicit categorize bag reaches the booked business lines per key, never the VAT line (the categorize route sets it after the build)', () => {
      const template = makeCategorizationTemplate({
        debit_account: '5410',
        credit_account: '1930',
        line_pattern: [
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
          { account: '5410', type: 'business', side: 'debit', ratio: 1, dimensions: { '1': 'KS01', '6': 'P001' } },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({ amount: -1250 })

      const mapping = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')
      mapping.dimensions = { '6': 'P002' }
      const lines = buildTransactionEntryLines(tx, mapping)

      expect(lines.find((l) => l.account_number === '5410')?.dimensions).toEqual({ '1': 'KS01', '6': 'P002' })
      expect(lines.find((l) => l.account_number === '2641')?.dimensions).toBeUndefined()
      expect(lines.find((l) => l.account_number === '1930')?.dimensions).toBeUndefined()
    })
  })

  describe('populateTemplatesFromSieVouchers: line-pattern dimension learning', () => {
    /**
     * Queue-based supabase mock that also records `.insert()` payloads per
     * table, so assertions can inspect the stored line_pattern. Follows the
     * capture pattern in lib/pending-operations/__tests__/create-invoice-executor.test.ts.
     */
    function createCapturingSupabase(results: Array<{ data?: unknown; error?: unknown }>) {
      const queue = [...results]
      const inserts: Record<string, unknown[]> = {}

      const from = vi.fn((_table: string) => {
        const raw = queue.shift() ?? { data: null, error: null }
        const result = { data: raw.data ?? null, error: raw.error ?? null }
        const chain: object = new Proxy(
          {},
          {
            get(_target, prop) {
              if (prop === 'then') {
                return (resolve: (v: unknown) => void) => resolve(result)
              }
              if (prop === 'insert') {
                return (payload: unknown) => {
                  ;(inserts[_table] ??= []).push(payload)
                  return chain
                }
              }
              return () => chain
            },
          },
        )
        return chain
      })

      return { supabase: { from }, inserts }
    }

    function capturedLinePattern(inserts: Record<string, unknown[]>): LinePatternEntry[] {
      const rows = inserts['categorization_templates']
      expect(rows).toHaveLength(1)
      const row = rows[0] as { line_pattern: LinePatternEntry[] | null }
      expect(row.line_pattern).not.toBeNull()
      return row.line_pattern!
    }

    it('preserves a business line bag only when EVERY voucher occurrence has the identical bag', async () => {
      // Two business accounts → not "simple", so the pattern is stored as
      // line_pattern JSONB. All three vouchers tag both accounts identically.
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Projektbygget AB',
          number: i + 1,
          lines: [
            { account: '1930', amount: -1100 },
            { account: '6212', amount: 600, dimensions: { '1': 'KS01' } },
            { account: '5410', amount: 500, dimensions: { '6': 'P001' } },
          ],
        })
      )

      const { supabase, inserts } = createCapturingSupabase([
        { data: [] }, // pre-fetch existing templates
        { data: null }, // insert
      ])

      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      expect(count).toBe(1)

      const pattern = capturedLinePattern(inserts)
      expect(pattern.find((e) => e.account === '6212')?.dimensions).toEqual({ '1': 'KS01' })
      expect(pattern.find((e) => e.account === '5410')?.dimensions).toEqual({ '6': 'P001' })
    })

    it('drops the bag when a voucher disagrees, or leaves the line untagged', async () => {
      // 6212 conflicts across vouchers (KS01 vs KS02); 5410 is untagged in one
      // voucher. Both must lose the bag: a template must never invent a tag
      // history does not consistently support.
      const linesFor = (v: number): SIETransactionLine[] => [
        { account: '1930', amount: -1100 },
        { account: '6212', amount: 600, dimensions: v === 2 ? { '1': 'KS02' } : { '1': 'KS01' } },
        v === 2
          ? { account: '5410', amount: 500 }
          : { account: '5410', amount: 500, dimensions: { '6': 'P001' } },
      ]
      const vouchers = [1, 2, 3].map((v) =>
        makeSIEVoucher({ description: 'Projektbygget AB', number: v, lines: linesFor(v) })
      )

      const { supabase, inserts } = createCapturingSupabase([
        { data: [] }, // pre-fetch existing templates
        { data: null }, // insert
      ])

      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      expect(count).toBe(1)

      const pattern = capturedLinePattern(inserts)
      expect(pattern.find((e) => e.account === '6212')?.dimensions).toBeUndefined()
      expect(pattern.find((e) => e.account === '5410')?.dimensions).toBeUndefined()
    })
  })
})

// ── learning-loop repair (issue #865) ────────────────────────

describe('line-pattern rounding diff on 3740 (issue #1898)', () => {
  const expenseTriple = (ratio: number): LinePatternEntry[] => [
    { account: '6110', type: 'business', side: 'debit', ratio },
    { account: '6212', type: 'business', side: 'debit', ratio },
    { account: '6991', type: 'business', side: 'debit', ratio },
  ]

  function entrySums(
    tx: Parameters<typeof buildTransactionEntryLines>[0],
    result: Parameters<typeof buildTransactionEntryLines>[1],
  ) {
    const lines = buildTransactionEntryLines(tx, result)
    return {
      debits: roundOre(lines.reduce((s, l) => s + l.debit_amount, 0)),
      credits: roundOre(lines.reduce((s, l) => s + l.credit_amount, 0)),
    }
  }

  it('books an over-allocating pattern rounding diff on 3740 opposite the business side', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6110',
      credit_account: '1930',
      line_pattern: expenseTriple(0.3334),
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
    const tx = makeTransaction({ amount: -100 })

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    // 3 x 33.34 = 100.02 over-allocates by 0.02: 3740 must offset on the credit side
    for (const account of ['6110', '6212', '6991']) {
      expect(result.vat_lines.find((l) => l.account_number === account)?.debit_amount).toBe(33.34)
    }
    const rounding = result.vat_lines.find((l) => l.account_number === '3740')
    expect(rounding?.credit_amount).toBe(0.02)
    expect(rounding?.debit_amount).toBe(0)
    const { debits, credits } = entrySums(tx, result)
    expect(debits).toBe(100.02)
    expect(credits).toBe(100.02)
  })

  it('balances a normalized 50/50 pattern on an odd-ore amount', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6110',
      credit_account: '1930',
      line_pattern: [
        { account: '6110', type: 'business', side: 'debit', ratio: 0.5 },
        { account: '6212', type: 'business', side: 'debit', ratio: 0.5 },
      ],
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
    const tx = makeTransaction({ amount: -100.03 })

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    // 50.015 rounds to 50.02 twice: ratios that sum to exactly 1 still over-allocate
    expect(result.vat_lines.find((l) => l.account_number === '6110')?.debit_amount).toBe(50.02)
    expect(result.vat_lines.find((l) => l.account_number === '6212')?.debit_amount).toBe(50.02)
    const rounding = result.vat_lines.find((l) => l.account_number === '3740')
    expect(rounding?.credit_amount).toBe(0.01)
    expect(rounding?.debit_amount).toBe(0)
    const { debits, credits } = entrySums(tx, result)
    expect(debits).toBe(credits)
  })

  it('rounds an exact half öre up even where its double sits below the half', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6110',
      credit_account: '1930',
      line_pattern: [
        { account: '6110', type: 'business', side: 'debit', ratio: 0.5 },
        { account: '6212', type: 'business', side: 'debit', ratio: 0.5 },
      ],
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
    const tx = makeTransaction({ amount: -2.01 })

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    // Half of 2.01 is 1.005, stored as 1.00499999…: a naive Math.round(x * 100) / 100
    // gave 1.00 twice. roundOre gives 1.01 twice, like 50.015 above, and 3740 offsets.
    expect(result.vat_lines.find((l) => l.account_number === '6110')?.debit_amount).toBe(1.01)
    expect(result.vat_lines.find((l) => l.account_number === '6212')?.debit_amount).toBe(1.01)
    const rounding = result.vat_lines.find((l) => l.account_number === '3740')
    expect(rounding?.credit_amount).toBe(0.01)
    expect(rounding?.debit_amount).toBe(0)
    const { debits, credits } = entrySums(tx, result)
    expect(debits).toBe(2.02)
    expect(credits).toBe(2.02)
  })

  it('keeps an under-allocating diff on the business side', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6110',
      credit_account: '1930',
      line_pattern: expenseTriple(0.333),
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
    const tx = makeTransaction({ amount: -100 })

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    // 3 x 33.30 = 99.90 under-allocates by 0.10: unchanged business-side placement
    const rounding = result.vat_lines.find((l) => l.account_number === '3740')
    expect(rounding?.debit_amount).toBe(0.1)
    expect(rounding?.credit_amount).toBe(0)
    const { debits, credits } = entrySums(tx, result)
    expect(debits).toBe(100)
    expect(credits).toBe(100)
  })

  it('mirrors the over-allocation rounding leg on sign mismatch', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6110',
      credit_account: '1930',
      line_pattern: expenseTriple(0.3334),
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
    const tx = makeTransaction({ amount: 100 }) // refund of a three-way expense

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    expect(result.direction_mismatch).toBe(true)
    for (const account of ['6110', '6212', '6991']) {
      expect(result.vat_lines.find((l) => l.account_number === account)?.credit_amount).toBe(33.34)
    }
    // Mirrored business side is credit, so the over-allocation offset lands on debit
    const rounding = result.vat_lines.find((l) => l.account_number === '3740')
    expect(rounding?.debit_amount).toBe(0.02)
    expect(rounding?.credit_amount).toBe(0)
    const { debits, credits } = entrySums(tx, result)
    expect(debits).toBe(100.02)
    expect(credits).toBe(100.02)
  })
})

describe('learning-loop repair (issue #865)', () => {
  /** Queue-based mock that records insert payloads per table (see PR7 block). */
  function createCapturingSupabase(results: Array<{ data?: unknown; error?: unknown }>) {
    const queue = [...results]
    const inserts: Record<string, unknown[]> = {}

    const from = vi.fn((_table: string) => {
      const raw = queue.shift() ?? { data: null, error: null }
      const result = { data: raw.data ?? null, error: raw.error ?? null }
      const chain: object = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'then') {
              return (resolve: (v: unknown) => void) => resolve(result)
            }
            if (prop === 'insert') {
              return (payload: unknown) => {
                ;(inserts[_table] ??= []).push(payload)
                return chain
              }
            }
            return () => chain
          },
        },
      )
      return chain
    })

    return { supabase: { from }, inserts }
  }

  function capturedTemplateRow(inserts: Record<string, unknown[]>) {
    const rows = inserts['categorization_templates']
    expect(rows).toHaveLength(1)
    return rows[0] as {
      vat_treatment: string | null
      vat_account: string | null
      line_pattern: LinePatternEntry[] | null
      debit_account: string
      credit_account: string
    }
  }

  describe('direction mismatch (refunds/repayments)', () => {
    it('mirrors an expense-learned template for an incoming refund, with reversed input VAT', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
        vat_treatment: 'standard_25',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({ amount: 1250 }) // money IN from an expense counterparty

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      // Mirrored: settle on debit (bank), reduce the expense on credit
      expect(result.debit_account).toBe('1930')
      expect(result.credit_account).toBe('6200')
      expect(result.requires_review).toBe(true)
      expect(result.direction_mismatch).toBe(true)
      // Input VAT mirrored: credit 2641 for the VAT share of 1250 = 250
      expect(result.vat_lines).toHaveLength(1)
      expect(result.vat_lines[0].account_number).toBe('2641')
      expect(result.vat_lines[0].credit_amount).toBe(250)
      expect(result.vat_lines[0].debit_amount).toBe(0)
    })

    it('mirrors both fiktiv-moms legs for a reverse-charge credit note, and the entry balances', () => {
      const template = makeCategorizationTemplate({
        counterparty_name: 'google cloud emea',
        debit_account: '4535',
        credit_account: '1930',
        vat_treatment: 'reverse_charge',
        vat_account: '2645',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({ amount: 5000 }) // credit note from an RC supplier

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'aktiebolag')

      expect(result.direction_mismatch).toBe(true)
      // Original purchase books debit 2645 / credit 2614; the mirror flips both
      const in2645 = result.vat_lines.find((l) => l.account_number === '2645')
      const out2614 = result.vat_lines.find((l) => l.account_number === '2614')
      expect(in2645?.credit_amount).toBe(1250)
      expect(out2614?.debit_amount).toBe(1250)

      // End-to-end: the RC pair nets to zero, business keeps the gross amount,
      // and the whole entry balances
      const lines = buildTransactionEntryLines(tx, result)
      const debits = roundOre(lines.reduce((s, l) => s + l.debit_amount, 0))
      const credits = roundOre(lines.reduce((s, l) => s + l.credit_amount, 0))
      expect(debits).toBe(credits)
      expect(lines.find((l) => l.account_number === '4535')?.credit_amount).toBe(5000)
    })

    it('mirrors an income-learned template for an outgoing repayment, without VAT lines', () => {
      const template = makeCategorizationTemplate({
        counterparty_name: 'kund ab',
        debit_account: '1930',
        credit_account: '3001',
        vat_treatment: null,
        vat_account: null,
      })
      const match = { template, matchMethod: 'exact_normalized' as const, confidence: 0.8 }
      const tx = makeTransaction({ amount: -5000 }) // money OUT to an income counterparty

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'aktiebolag')

      expect(result.debit_account).toBe('3001')
      expect(result.credit_account).toBe('1930')
      expect(result.requires_review).toBe(true)
      expect(result.direction_mismatch).toBe(true)
      expect(result.vat_lines).toHaveLength(0)
    })

    it('mirrors every side of a multi-line pattern on sign mismatch', () => {
      const template = makeCategorizationTemplate({
        debit_account: '5410',
        credit_account: '1930',
        line_pattern: [
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
          { account: '5410', type: 'business', side: 'debit', ratio: 1 },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({ amount: 1250 }) // refund of a multi-line expense

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.all_lines_complete).toBe(true)
      expect(result.requires_review).toBe(true)
      expect(result.direction_mismatch).toBe(true)
      expect(result.debit_account).toBe('1930')
      expect(result.credit_account).toBe('5410')
      const vat = result.vat_lines.find((l) => l.account_number === '2641')
      expect(vat?.credit_amount).toBe(250)
      expect(vat?.debit_amount).toBe(0)
      const business = result.vat_lines.find((l) => l.account_number === '5410')
      expect(business?.credit_amount).toBe(1000)
      expect(business?.debit_amount).toBe(0)
    })

    it('does not learn from a direction-mismatched booking', async () => {
      const { supabase } = createQueuedMockSupabase()
      const tx = makeTransaction({ merchant_name: 'Telia Sverige AB', amount: 1250 })

      await upsertCounterpartyTemplate(
        supabase as never,
        'company-1',
        tx,
        {
          rule: null,
          debit_account: '1930',
          credit_account: '6200',
          risk_level: 'NONE',
          confidence: 0.85,
          requires_review: true,
          direction_mismatch: true,
          default_private: false,
          vat_lines: [],
          description: 'Motpart: telia (retur/återbetalning)',
        },
        'user_approved',
      )

      expect(supabase.from).not.toHaveBeenCalled()
    })

    it('refuses an opposite-direction "correction" of an existing template', async () => {
      const { supabase } = createQueuedMockSupabase()
      const existing = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
      })

      const params: TemplateUpsertParams = {
        counterpartyName: 'telia',
        aliases: ['telia refund'],
        debitAccount: '1930', // refund shape: settlement moved to debit
        creditAccount: '3990',
        vatTreatment: null,
        vatAccount: null,
        category: null,
        occurrenceCount: 1,
        confidence: 0.45,
        lastSeenDate: '2024-07-01',
        source: 'user_approved',
      }

      const written = await insertOrUpdateTemplate(supabase as never, 'company-1', params, existing)

      expect(written).toBe(false)
      expect(supabase.from).not.toHaveBeenCalled()
    })

    it('falls back to the pattern direction when the legacy fields cannot classify a multi-line template', async () => {
      const { supabase } = createQueuedMockSupabase()
      // Both legacy fields settlement-ish → legacy direction 'unknown';
      // the pattern's business sides say expense.
      const existing = makeCategorizationTemplate({
        debit_account: '2440',
        credit_account: '1930',
        line_pattern: [
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
          { account: '5410', type: 'business', side: 'debit', ratio: 1 },
        ],
      })

      const params: TemplateUpsertParams = {
        counterpartyName: 'telia',
        aliases: [],
        debitAccount: '1930', // income-shaped: opposite of the learned pattern
        creditAccount: '3001',
        vatTreatment: null,
        vatAccount: null,
        category: null,
        occurrenceCount: 1,
        confidence: 0.45,
        lastSeenDate: '2024-07-01',
        source: 'user_approved',
      }

      const written = await insertOrUpdateTemplate(supabase as never, 'company-1', params, existing)

      expect(written).toBe(false)
      expect(supabase.from).not.toHaveBeenCalled()
    })

    it('still applies a same-direction account correction', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const existing = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
      })
      enqueue({ data: null }) // update

      const params: TemplateUpsertParams = {
        counterpartyName: 'telia',
        aliases: [],
        debitAccount: '6230', // still expense-shaped
        creditAccount: '1930',
        vatTreatment: 'standard_25',
        vatAccount: '2641',
        category: null,
        occurrenceCount: 1,
        confidence: 0.45,
        lastSeenDate: '2024-07-01',
        source: 'user_approved',
      }

      const written = await insertOrUpdateTemplate(supabase as never, 'company-1', params, existing)

      expect(written).toBe(true)
      expect(supabase.from).toHaveBeenCalledWith('categorization_templates')
    })
  })

  describe('reduced_12 templates across the livsmedel transition (2026-04-01)', () => {
    const staleTemplate = () => makeCategorizationTemplate({
      debit_account: '4010',
      credit_account: '1930',
      vat_treatment: 'reduced_12',
      last_seen_date: '2026-03-10', // learned before the 12→6 livsmedel change
    })

    it('review-gates a stale 12% template applied after the transition', () => {
      const match = { template: staleTemplate(), matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({ amount: -560, date: '2026-05-02' })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.requires_review).toBe(true)
      expect(result.direction_mismatch).toBeUndefined()
    })

    it('does not gate a 12% template re-confirmed after the transition', () => {
      const template = makeCategorizationTemplate({
        debit_account: '5831', // e.g. restaurant/hotel: legitimately still 12%
        credit_account: '1930',
        vat_treatment: 'reduced_12',
        last_seen_date: '2026-04-20',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({ amount: -560, date: '2026-05-02' })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.requires_review).toBe(false)
    })

    it('does not gate pre-transition transaction dates or other rates', () => {
      const match = { template: staleTemplate(), matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const backdated = makeTransaction({ amount: -560, date: '2026-03-20' })
      expect(
        buildMappingResultFromCounterpartyTemplate(match, backdated, 'enskild_firma').requires_review
      ).toBe(false)

      const t25 = makeCategorizationTemplate({
        vat_treatment: 'standard_25',
        last_seen_date: '2026-03-10',
      })
      const match25 = { template: t25, matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({ amount: -560, date: '2026-05-02' })
      expect(
        buildMappingResultFromCounterpartyTemplate(match25, tx, 'enskild_firma').requires_review
      ).toBe(false)
    })

    it('review-gates a stale multi-line pattern carrying a 12% VAT entry', () => {
      const template = makeCategorizationTemplate({
        debit_account: '4010',
        credit_account: '1930',
        vat_treatment: null,
        last_seen_date: '2026-02-01',
        line_pattern: [
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.12 },
          { account: '4010', type: 'business', side: 'debit', ratio: 1 },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({ amount: -1120, date: '2026-05-02' })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      expect(result.requires_review).toBe(true)
    })
  })

  describe('SEK resolution for foreign-currency transactions', () => {
    it('computes legacy VAT lines from the SEK amount, not the foreign amount', () => {
      const template = makeCategorizationTemplate({
        debit_account: '6200',
        credit_account: '1930',
        vat_treatment: 'standard_25',
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
      const tx = makeTransaction({
        amount: -100,
        currency: 'EUR',
        amount_sek: -1100,
        exchange_rate: 11,
      })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      // VAT share of 1100 SEK at 25% = 220, not 20 (which the EUR amount gives)
      expect(result.vat_lines[0].debit_amount).toBe(220)
    })

    it('computes multi-line pattern amounts from the SEK amount so the entry balances', () => {
      const template = makeCategorizationTemplate({
        debit_account: '5410',
        credit_account: '1930',
        line_pattern: [
          { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
          { account: '5410', type: 'business', side: 'debit', ratio: 1 },
        ],
      })
      const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.9 }
      const tx = makeTransaction({
        amount: -100,
        currency: 'EUR',
        amount_sek: -1100,
        exchange_rate: 11,
      })

      const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

      const vat = result.vat_lines.find((l) => l.account_number === '2641')
      const business = result.vat_lines.find((l) => l.account_number === '5410')
      expect(vat?.debit_amount).toBe(220)
      expect(business?.debit_amount).toBe(880)
      // Non-settlement lines sum to the SEK settlement amount: entry balances
      const totalDebits = result.vat_lines.reduce((s, l) => s + l.debit_amount, 0)
      expect(totalDebits).toBe(1100)
    })
  })

  describe('SIE VAT-rate inference (2641 is rate-agnostic)', () => {
    it('learns reduced_12 from voucher amounts instead of hardcoding 25%', async () => {
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Restaurang AB',
          number: i + 1,
          lines: [
            { account: '1930', amount: -1120 },
            { account: '6072', amount: 1000 },
            { account: '2641', amount: 120 }, // 12% of the 1000 net
          ],
        })
      )

      const { supabase, inserts } = createCapturingSupabase([
        { data: [] }, // pre-fetch existing templates
        { data: null }, // insert
      ])

      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      expect(count).toBe(1)

      const row = capturedTemplateRow(inserts)
      expect(row.vat_treatment).toBe('reduced_12')
      expect(row.vat_account).toBe('2641')
    })

    it('learns the moms as unknown, never as none, when it is no Swedish rate of the net', async () => {
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Utlandet Ltd',
          number: i + 1,
          lines: [
            { account: '1930', amount: -1190 },
            { account: '6100', amount: 1000 },
            { account: '2641', amount: 190 }, // 19%: not a Swedish rate
          ],
        })
      )

      const { supabase, inserts } = createCapturingSupabase([
        { data: [] },
        { data: null },
      ])

      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      expect(count).toBe(1)

      const row = capturedTemplateRow(inserts)
      expect(row.vat_treatment).toBe('unknown')
      expect(row.vat_account).toBe('2641')
    })

    // #997: a replay regenerates the fiktiv moms (learnedReverseChargeLines,
    // patternReverseChargeLines) instead of reading it back, so a voucher whose
    // moms it would book on other accounts must teach nothing. Learned, import
    // VAT came back as reverse charge (2614 ruta 30 and a 4535 basis in ruta 21
    // instead of 2615 ruta 60 and ruta 50), domestic reverse charge's basis in
    // ruta 21 instead of 24, and 12 % as 25 %.
    async function learnedFrom(lines: SIETransactionLine[]) {
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({ description: 'Leverantor AB', number: i + 1, lines }),
      )
      const { supabase, inserts } = createCapturingSupabase([
        { data: [] },
        { data: null },
      ])
      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      return { count, row: count > 0 ? capturedTemplateRow(inserts) : null }
    }

    it('teaches nothing from import VAT on an ordinary cost account (2645/2615, #997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4010', amount: 1000 },
        { account: '2645', amount: 250 },
        { account: '2615', amount: -250 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from import VAT booked on the ruta 50 account 4545 (#997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4545', amount: 1000 },
        { account: '2645', amount: 250 },
        { account: '2615', amount: -250 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from import VAT beside a 4545/4598 basis pair, whose replay drops the moms (#997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4010', amount: 1000 },
        { account: '4545', amount: 1000 },
        { account: '4598', amount: -1000 },
        { account: '2645', amount: 250 },
        { account: '2615', amount: -250 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from domestic reverse charge without a basis pair (2647/2614, #997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4010', amount: 1000 },
        { account: '2647', amount: 250 },
        { account: '2614', amount: -250 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from 12 % reverse charge on an account that does not carry the sats (2624, #997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4010', amount: 1000 },
        { account: '2645', amount: 120 },
        { account: '2624', amount: -120 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from reverse charge beside a deductible moms line, which the simple replay drops (#997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1250 },
        { account: '4010', amount: 1000 },
        { account: '2641', amount: 250 },
        { account: '2645', amount: 250 },
        { account: '2614', amount: -250 },
      ])
      expect(count).toBe(0)
    })

    it('learns 12 % reverse charge on the EU-goods 12 % basis account, which replays at its own sats', async () => {
      const { count, row } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4516', amount: 1000 },
        { account: '2645', amount: 120 },
        { account: '2624', amount: -120 },
      ])
      expect(count).toBe(1)
      expect(row).toMatchObject({ debit_account: '4516', vat_treatment: 'reverse_charge', line_pattern: null })
      const template = makeCategorizationTemplate({
        debit_account: '4516', credit_account: '1930', vat_treatment: 'reverse_charge', vat_account: '2645',
      })
      const booked = reconcileRcBasisWithCostLines(
        buildMappingResultFromCounterpartyTemplate(
          { template, matchMethod: 'exact_alias', confidence: 0.9 }, makeTransaction({ amount: -1000 }), 'aktiebolag',
        ),
        new Map(),
      )
      expect(booked.vat_lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['2645', 120, 0],
        ['2624', 0, 120],
      ])
    })

    it('still learns domestic reverse charge with its 4425/4598 basis pair, which replays 2647/2614', async () => {
      const { count, row } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4010', amount: 1000 },
        { account: '4425', amount: 1000 },
        { account: '4598', amount: -1000 },
        { account: '2647', amount: 250 },
        { account: '2614', amount: -250 },
      ])
      expect(count).toBe(1)
      const learned = row?.line_pattern as LinePatternEntry[]
      expect(learned.map((e) => e.account).sort()).toEqual(['4010', '4425', '4598'])
      expect(patternReplayPlan(learned).rcPair?.kind).toBe('domestic_services')
    })

    it('teaches the bank-link door nothing from an import verifikat either (verifikatTemplateShape, #997)', () => {
      expect(verifikatTemplateShape([
        { account: '1930', amount: -1000 },
        { account: '4010', amount: 1000 },
        { account: '2645', amount: 250 },
        { account: '2615', amount: -250 },
      ])).toBeNull()
      expect(verifikatTemplateShape([
        { account: '1930', amount: -1000 },
        { account: '6540', amount: 1000 },
        { account: '2645', amount: 250 },
        { account: '2614', amount: -250 },
      ])).toMatchObject({ vatTreatment: 'reverse_charge', vatAccount: '2645' })
    })

    it('teaches nothing from two basis pairs on one 4598, which averaging merges into another split of the sats (#997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4010', amount: 1000 },
        { account: '4515', amount: 500 },
        { account: '4598', amount: -500 },
        { account: '4516', amount: 500 },
        { account: '4598', amount: -500 },
        { account: '2645', amount: 185 },
        { account: '2614', amount: -125 },
        { account: '2624', amount: -60 },
      ])
      expect(count).toBe(0)
    })

    it('learns reverse charge booked on two lines of one cost account, which averages to a simple pair', async () => {
      const { count, row } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '6540', amount: 600 },
        { account: '6540', amount: 400 },
        { account: '2645', amount: 250 },
        { account: '2614', amount: -250 },
      ])
      expect(count).toBe(1)
      expect(row).toMatchObject({ debit_account: '6540', vat_treatment: 'reverse_charge', line_pattern: null })
    })

    it('teaches nothing from a reverse-charge credit note, which the simple builder replays without moms (#997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: 1000 },
        { account: '6540', amount: -1000 },
        { account: '2645', amount: -250 },
        { account: '2614', amount: 250 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from reverse charge on the import account 4545, whose replay adds a ruta 21 basis to ruta 50 (#997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '4545', amount: 1000 },
        { account: '2645', amount: 250 },
        { account: '2614', amount: -250 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from a basis pair without fiktiv moms, whose replay adds 2645/2614 (#997)', async () => {
      const { count } = await learnedFrom([
        { account: '1930', amount: -1000 },
        { account: '6540', amount: 1000 },
        { account: '4535', amount: 1000 },
        { account: '4598', amount: -1000 },
      ])
      expect(count).toBe(0)
    })

    it('teaches nothing from a purchase whose first bank line is a debit, which the template reads as income (#997)', async () => {
      const lines = [
        { account: '1930', amount: 100 },
        { account: '1930', amount: -1100 },
        { account: '6540', amount: 1000 },
        { account: '2645', amount: 250 },
        { account: '2614', amount: -250 },
      ]
      expect((await learnedFrom(lines)).count).toBe(0)
      expect(verifikatTemplateShape(lines)).toBeNull()
    })

    it('leaves a counterparty untaught when its dominant shape teaches nothing, never its minority (#997)', async () => {
      const imports = Array.from({ length: 8 }, (_, i) =>
        makeSIEVoucher({
          description: 'Leverantor AB',
          number: i + 1,
          lines: [
            { account: '1930', amount: -1000 },
            { account: '4010', amount: 1000 },
            { account: '2645', amount: 250 },
            { account: '2615', amount: -250 },
          ],
        }),
      )
      const others = Array.from({ length: 2 }, (_, i) =>
        makeSIEVoucher({
          description: 'Leverantor AB',
          number: i + 20,
          lines: [
            { account: '1930', amount: -1250 },
            { account: '5710', amount: 1000 },
            { account: '2641', amount: 250 },
          ],
        }),
      )
      const { supabase } = createCapturingSupabase([
        { data: [] },
        { data: null },
      ])
      expect(await populateTemplatesFromSieVouchers(supabase as never, 'company-1', [...imports, ...others])).toBe(0)
    })

    async function learnedFromMix(groups: { count: number; lines: SIETransactionLine[] }[]) {
      let number = 0
      const vouchers = groups.flatMap(({ count, lines }) =>
        Array.from({ length: count }, () => makeSIEVoucher({ description: 'Leverantor AB', number: ++number, lines })),
      )
      const { supabase, inserts } = createCapturingSupabase([
        { data: [] },
        { data: null },
      ])
      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      return { count, row: count > 0 ? capturedTemplateRow(inserts) : null }
    }

    it('still learns the plain booking when one voucher of ten carries fiktiv moms (#997)', async () => {
      const { count, row } = await learnedFromMix([
        { count: 9, lines: [{ account: '1930', amount: -1000 }, { account: '6540', amount: 1000 }] },
        {
          count: 1,
          lines: [
            { account: '1930', amount: -1000 },
            { account: '6540', amount: 1000 },
            { account: '2645', amount: 250 },
            { account: '2614', amount: -250 },
          ],
        },
      ])
      expect(count).toBe(1)
      expect(row).toMatchObject({ debit_account: '6540', vat_treatment: null, vat_account: null, line_pattern: null })
    })

    it('still learns EU reverse charge when one voucher of ten booked 12 % (#997)', async () => {
      const { count, row } = await learnedFromMix([
        {
          count: 9,
          lines: [
            { account: '1930', amount: -1000 },
            { account: '6540', amount: 1000 },
            { account: '2645', amount: 250 },
            { account: '2614', amount: -250 },
          ],
        },
        {
          count: 1,
          lines: [
            { account: '1930', amount: -1000 },
            { account: '6540', amount: 1000 },
            { account: '2645', amount: 120 },
            { account: '2624', amount: -120 },
          ],
        },
      ])
      expect(count).toBe(1)
      expect(row).toMatchObject({ debit_account: '6540', vat_treatment: 'reverse_charge', vat_account: '2645' })
    })

    it('still teaches the bank-link door a cost account booked on two lines beside its basis pair (#997)', () => {
      const shape = verifikatTemplateShape([
        { account: '1930', amount: -1000 },
        { account: '6540', amount: 600 },
        { account: '6540', amount: 400 },
        { account: '4535', amount: 1000 },
        { account: '4598', amount: -1000 },
        { account: '2645', amount: 250 },
        { account: '2614', amount: -250 },
      ])
      const learned = shape?.linePattern as LinePatternEntry[]
      expect(learned.map((e) => e.account).sort()).toEqual(['4535', '4598', '6540', '6540'])
      expect(patternReplayPlan(learned).rcPair).toMatchObject({ kind: 'eu_services', rate: 0.25 })
    })

    it('learns reverse_charge for counterparties booked with fiktiv moms', async () => {
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Google Cloud EMEA',
          number: i + 1,
          lines: [
            { account: '1930', amount: -1000 },
            { account: '4535', amount: 1000 },
            { account: '2645', amount: 250 },
            { account: '2614', amount: -250 },
          ],
        })
      )

      const { supabase, inserts } = createCapturingSupabase([
        { data: [] },
        { data: null },
      ])

      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      expect(count).toBe(1)

      const row = capturedTemplateRow(inserts)
      expect(row.vat_treatment).toBe('reverse_charge')
      expect(row.vat_account).toBe('2645')
      expect(row.debit_account).toBe('4535')
      expect(row.credit_account).toBe('1930')
      // Simple pattern: RC legs are regenerated from the treatment at booking
      expect(row.line_pattern).toBeNull()
    })
  })

  describe('write-failure visibility', () => {
    it('populateTemplatesFromSieVouchers counts only rows actually written', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      const vouchers = Array.from({ length: 3 }, (_, i) =>
        makeSIEVoucher({
          description: 'Telia',
          number: i + 1,
          lines: [{ account: '1930', amount: -1000 }, { account: '6212', amount: 1000 }],
        })
      )

      enqueue({ data: [] }) // pre-fetch existing templates
      enqueue({ data: { vat_registered: true } }) // company_settings
      enqueue({ error: { message: 'null value in column "user_id"' } }) // insert fails

      const count = await populateTemplatesFromSieVouchers(supabase as never, 'company-1', vouchers)
      expect(count).toBe(0)
    })

    it('insertOrUpdateTemplate returns false on insert error instead of swallowing it', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ error: { message: 'violates row-level security policy' } })

      const written = await insertOrUpdateTemplate(supabase as never, 'company-1', {
        counterpartyName: 'telia',
        aliases: [],
        debitAccount: '6200',
        creditAccount: '1930',
        vatTreatment: null,
        vatAccount: null,
        category: null,
        occurrenceCount: 1,
        confidence: 0.45,
        lastSeenDate: '2024-06-15',
        source: 'user_approved',
      }, null)

      expect(written).toBe(false)
    })
  })
})

// ── Runtime dimension learning (default_dimensions) ─────────────────────────

describe('counterparty template default_dimensions', () => {
  /**
   * The queued mock's chain proxy discards call args by design, so capture
   * .insert/.update payloads with a thin wrapper around the original
   * implementation.
   */
  function captureWrites(supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']) {
    const writes: { insert: unknown[]; update: unknown[] } = { insert: [], update: [] }
    const originalFrom = supabase.from.getMockImplementation()!
    supabase.from.mockImplementation((table: string) => {
      const chain = originalFrom(table) as object
      return new Proxy(chain, {
        get(target, prop, receiver) {
          if (prop === 'insert' || prop === 'update') {
            return (rows: unknown) => {
              writes[prop].push(rows)
              return (Reflect.get(target, prop, receiver) as (r: unknown) => unknown)(rows)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    })
    return writes
  }

  const baseMappingResult = {
    rule: null,
    debit_account: '5410',
    credit_account: '1930',
    risk_level: 'NONE' as const,
    confidence: 0.9,
    requires_review: false,
    default_private: false,
    vat_lines: [],
    description: 'Test',
  }

  it('learns the booked bag on a fresh template insert', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const writes = captureWrites(supabase)
    const tx = makeTransaction({ merchant_name: 'Spotify AB', date: '2026-07-01' })

    enqueue({ data: null }) // no existing template
    enqueue({ data: null }) // insert ok

    await upsertCounterpartyTemplate(
      supabase as never,
      'company-1',
      tx,
      { ...baseMappingResult, dimensions: { '6': 'P001' } },
      'user_approved',
    )

    expect(writes.insert).toHaveLength(1)
    expect(writes.insert[0]).toMatchObject({ default_dimensions: { '6': 'P001' } })
  })

  it('replaces the stored bag when a re-approval carries a new one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const writes = captureWrites(supabase)
    const existing = makeCategorizationTemplate({
      debit_account: '5410',
      credit_account: '1930',
      occurrence_count: 3,
    })
    const tx = makeTransaction({ merchant_name: 'telia', date: '2026-07-01' })

    enqueue({ data: existing })
    enqueue({ data: null }) // update ok

    await upsertCounterpartyTemplate(
      supabase as never,
      'company-1',
      tx,
      { ...baseMappingResult, dimensions: { '6': 'P002' } },
      'user_approved',
    )

    expect(writes.update).toHaveLength(1)
    expect(writes.update[0]).toMatchObject({ default_dimensions: { '6': 'P002' } })
  })

  it('an untagged booking never erases the learned bag', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const writes = captureWrites(supabase)
    const existing = makeCategorizationTemplate({
      debit_account: '5410',
      credit_account: '1930',
      occurrence_count: 3,
    })
    const tx = makeTransaction({ merchant_name: 'telia', date: '2026-07-01' })

    enqueue({ data: existing })
    enqueue({ data: null }) // update ok

    await upsertCounterpartyTemplate(
      supabase as never,
      'company-1',
      tx,
      baseMappingResult, // no dimensions
      'user_approved',
    )

    expect(writes.update).toHaveLength(1)
    expect(writes.update[0]).not.toHaveProperty('default_dimensions')
  })

  it('legacy single-line template match applies the learned bag', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6200',
      credit_account: '1930',
      vat_treatment: 'standard_25',
      default_dimensions: { '1': 'KS1', '6': 'P001' },
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
    const tx = makeTransaction({ amount: -1250 })

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    expect(result.dimensions).toEqual({ '1': 'KS1', '6': 'P001' })
  })

  it('a template without a learned bag sets no dimensions', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6200',
      credit_account: '1930',
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
    const tx = makeTransaction({ amount: -1250 })

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    expect(result).not.toHaveProperty('dimensions')
  })

  it('a mirrored refund keeps the learned bag so the reversal reduces the same project', () => {
    const template = makeCategorizationTemplate({
      debit_account: '6200',
      credit_account: '1930',
      vat_treatment: 'standard_25',
      default_dimensions: { '6': 'P001' },
    })
    const match = { template, matchMethod: 'exact_alias' as const, confidence: 0.85 }
    // Expense-learned template, incoming money: mirrored, review-gated.
    const tx = makeTransaction({ amount: 1250 })

    const result = buildMappingResultFromCounterpartyTemplate(match, tx, 'enskild_firma')

    expect(result.direction_mismatch).toBe(true)
    expect(result.dimensions).toEqual({ '6': 'P001' })
  })
})

// ============================================================
// Reverse-charge basis pair in a SIE-learned line pattern
// ============================================================

describe('reverse-charge basis pair in a learned line pattern', () => {
  // What SIE learning stores for a purchase booked 5420 + 4531/4598 + fiktiv
  // moms: the pair kept as business lines, the fiktiv moms dropped, and every
  // ratio normalised over all three lines.
  const supabaseShape: LinePatternEntry[] = [
    { account: '4531', type: 'business', side: 'debit', ratio: 0.3334 },
    { account: '4598', type: 'business', side: 'credit', ratio: 0.3333 },
    { account: '5420', type: 'business', side: 'debit', ratio: 0.3333 },
  ]

  function replay(pattern: LinePatternEntry[], amount: number, legacy = { debit: '5420', credit: '1930' }) {
    const template = makeCategorizationTemplate({
      debit_account: legacy.debit,
      credit_account: legacy.credit,
      vat_treatment: null,
      line_pattern: pattern,
    })
    const tx = makeTransaction({ amount })
    const result = buildMappingResultFromCounterpartyTemplate(
      { template, matchMethod: 'exact_alias', confidence: 0.9 }, tx, 'aktiebolag',
    )
    const entry = buildTransactionEntryLines(tx, result)
    return {
      result,
      lines: entry.map((l) => ({ account: l.account_number, debit: l.debit_amount, credit: l.credit_amount })),
      debits: roundOre(entry.reduce((s, l) => s + l.debit_amount, 0)),
      credits: roundOre(entry.reduce((s, l) => s + l.credit_amount, 0)),
    }
  }

  /** A client that answers the existing-templates read with none and captures the insert. */
  function capturingClient() {
    const inserted: Record<string, unknown>[] = []
    const queue = [{ data: [] as unknown[] }, { data: null }]
    const from = vi.fn(() => {
      const result = { data: queue.shift()?.data ?? null, error: null }
      const chain: object = new Proxy({}, {
        get(_target, prop) {
          if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result)
          if (prop === 'insert') {
            return (payload: Record<string, unknown>) => {
              inserted.push(payload)
              return chain
            }
          }
          return () => chain
        },
      })
      return chain
    })
    return { supabase: { from } as never, inserted }
  }

  it('replays the 250 kr Supabase shape balanced: cost, fiktiv moms and the ruta 22 basis on 4531/4598', () => {
    const { lines, debits, credits } = replay(supabaseShape, -250)
    expect(lines).toEqual([
      { account: '5420', debit: 250, credit: 0 },
      { account: '2645', debit: 62.5, credit: 0 },
      { account: '2614', debit: 0, credit: 62.5 },
      { account: '4531', debit: 250, credit: 0 },
      { account: '4598', debit: 0, credit: 250 },
      { account: '1930', debit: 0, credit: 250 },
    ])
    expect(debits).toBe(562.5)
    expect(credits).toBe(562.5)
    // The declaration reads the basis in ruta 22, the output VAT in ruta 30
    // and the deduction in ruta 48.
    expect(ACCOUNT_RUTA['4531'].box).toBe('ruta22')
    expect(ACCOUNT_RUTA['2614'].box).toBe('ruta30')
    expect(ACCOUNT_RUTA['2645'].box).toBe('ruta48')
  })

  it('keeps the learned accounts: an EU-services basis on 4535 and a company offset on 4599', () => {
    const { lines, debits, credits } = replay([
      { account: '4535', type: 'business', side: 'debit', ratio: 0.3334 },
      { account: '4599', type: 'business', side: 'credit', ratio: 0.3333 },
      { account: '6540', type: 'business', side: 'debit', ratio: 0.3333 },
    ], -1000)
    expect(lines).toEqual([
      { account: '6540', debit: 1000, credit: 0 },
      { account: '2645', debit: 250, credit: 0 },
      { account: '2614', debit: 0, credit: 250 },
      { account: '4535', debit: 1000, credit: 0 },
      { account: '4599', debit: 0, credit: 1000 },
      { account: '1930', debit: 0, credit: 1000 },
    ])
    expect(debits).toBe(credits)
  })

  // crm#1096: a learned pair beside a cost line whose momskod already reports
  // ruta 20-24 (the provider-code prefill gives 65xx a reverse-charge
  // treatment) counts the purchase twice. The booking door settles the pair
  // on the cost lines with the chart (reconcileRcBasisWithCostLines).
  function settled(pattern: LinePatternEntry[], amount: number, chart: ChartVatTreatments) {
    const template = makeCategorizationTemplate({
      debit_account: '6540', credit_account: '1930', vat_treatment: null, line_pattern: pattern,
    })
    const tx = makeTransaction({ amount })
    const result = reconcileRcBasisWithCostLines(
      buildMappingResultFromCounterpartyTemplate({ template, matchMethod: 'exact_alias', confidence: 0.9 }, tx, 'aktiebolag'),
      chart,
    )
    const entry = buildTransactionEntryLines(tx, result)
    return {
      lines: entry.map((l) => ({ account: l.account_number, debit: l.debit_amount, credit: l.credit_amount })),
      debits: roundOre(entry.reduce((s, l) => s + l.debit_amount, 0)),
      credits: roundOre(entry.reduce((s, l) => s + l.credit_amount, 0)),
    }
  }

  it('drops the learned pair beside a cost line whose momskod reports ruta 20-24 itself (crm#1096)', () => {
    const { lines, debits, credits } = settled([
      { account: '4535', type: 'business', side: 'debit', ratio: 0.3334 },
      { account: '4599', type: 'business', side: 'credit', ratio: 0.3333 },
      { account: '6540', type: 'business', side: 'debit', ratio: 0.3333 },
    ], -1000, chartOf({ '6540': 'reverse_charge_eu_services' }))
    expect(lines).toEqual([
      { account: '6540', debit: 1000, credit: 0 },
      { account: '2645', debit: 250, credit: 0 },
      { account: '2614', debit: 0, credit: 250 },
      { account: '1930', debit: 0, credit: 1000 },
    ])
    expect(debits).toBe(credits)
  })

  it('keeps the pair for the share of the purchase on cost lines that report nothing themselves (crm#1096)', () => {
    const { lines, debits, credits } = settled([
      { account: '4531', type: 'business', side: 'debit', ratio: 0.5 },
      { account: '4598', type: 'business', side: 'credit', ratio: 0.5 },
      { account: '5420', type: 'business', side: 'debit', ratio: 0.25 },
      { account: '6540', type: 'business', side: 'debit', ratio: 0.25 },
    ], -1000, chartOf({ '6540': 'reverse_charge_non_eu_services' }))
    expect(lines).toEqual(expect.arrayContaining([
      { account: '5420', debit: 500, credit: 0 },
      { account: '6540', debit: 500, credit: 0 },
      { account: '2645', debit: 250, credit: 0 },
      { account: '2614', debit: 0, credit: 250 },
      { account: '4531', debit: 500, credit: 0 },
      { account: '4598', debit: 0, credit: 500 },
      { account: '1930', debit: 0, credit: 1000 },
    ]))
    expect(lines).toHaveLength(7)
    expect(debits).toBe(credits)
  })

  it('learns the shape from SIE vouchers and replays it balanced on a new amount', async () => {
    const vouchers = Array.from({ length: 3 }, (_, i) =>
      makeSIEVoucher({
        description: 'Supabase',
        number: i + 1,
        lines: [
          { account: '1930', amount: -250 },
          { account: '5420', amount: 250 },
          { account: '4531', amount: 250 },
          { account: '4598', amount: -250 },
          { account: '2645', amount: 62.5 },
          { account: '2614', amount: -62.5 },
        ],
      })
    )
    const { supabase, inserted } = capturingClient()
    expect(await populateTemplatesFromSieVouchers(supabase, 'company-1', vouchers)).toBe(1)
    const learned = inserted[0].line_pattern as LinePatternEntry[]
    expect(learned.map((e) => e.account).sort()).toEqual(['4531', '4598', '5420'])

    const { lines, debits, credits } = replay(learned, -1234.56)
    expect(lines).toEqual(expect.arrayContaining([
      { account: '5420', debit: 1234.56, credit: 0 },
      { account: '2645', debit: 308.64, credit: 0 },
      { account: '2614', debit: 0, credit: 308.64 },
      { account: '4531', debit: 1234.56, credit: 0 },
      { account: '4598', debit: 0, credit: 1234.56 },
      { account: '1930', debit: 0, credit: 1234.56 },
    ]))
    expect(lines).toHaveLength(6)
    expect(debits).toBe(credits)
  })

  it('shares the payment over two cost lines by their learned split', async () => {
    const vouchers = Array.from({ length: 3 }, (_, i) =>
      makeSIEVoucher({
        description: 'Hosting Co',
        number: i + 1,
        lines: [
          { account: '1930', amount: -250 },
          { account: '5420', amount: 150 },
          { account: '6540', amount: 100 },
          { account: '4535', amount: 250 },
          { account: '4598', amount: -250 },
          { account: '2645', amount: 62.5 },
          { account: '2614', amount: -62.5 },
        ],
      })
    )
    const { supabase, inserted } = capturingClient()
    await populateTemplatesFromSieVouchers(supabase, 'company-1', vouchers)
    const { lines, debits, credits } = replay(inserted[0].line_pattern as LinePatternEntry[], -250)

    const debitOn = (account: string) => lines.find((l) => l.account === account)?.debit ?? 0
    // The stored ratios carry four decimals, so the split may move an öre or two.
    expect(roundOre(Math.abs(debitOn('5420') - 150))).toBeLessThanOrEqual(0.02)
    expect(roundOre(Math.abs(debitOn('6540') - 100))).toBeLessThanOrEqual(0.02)
    expect(debitOn('4535')).toBe(250)
    expect(debitOn('2645')).toBe(62.5)
    expect(debits).toBe(credits)
  })

  it('mirrors the whole set for a refund against a purchase-learned pair', () => {
    const { result, lines, debits, credits } = replay(supabaseShape, 250)
    expect(result.direction_mismatch).toBe(true)
    expect(lines).toEqual([
      { account: '1930', debit: 250, credit: 0 },
      { account: '5420', debit: 0, credit: 250 },
      { account: '2645', debit: 0, credit: 62.5 },
      { account: '2614', debit: 62.5, credit: 0 },
      { account: '4531', debit: 0, credit: 250 },
      { account: '4598', debit: 250, credit: 0 },
    ])
    expect(debits).toBe(credits)
  })

  it('reverses the set for an incoming row against a pair learned from a credit note', () => {
    const { result, lines, debits, credits } = replay([
      { account: '4515', type: 'business', side: 'credit', ratio: 0.3334 },
      { account: '4598', type: 'business', side: 'debit', ratio: 0.3333 },
      { account: '4010', type: 'business', side: 'credit', ratio: 0.3333 },
    ], 500, { debit: '1930', credit: '4010' })
    expect(result.direction_mismatch).toBeUndefined()
    expect(lines).toEqual([
      { account: '1930', debit: 500, credit: 0 },
      { account: '4010', debit: 0, credit: 500 },
      { account: '2645', debit: 0, credit: 125 },
      { account: '2614', debit: 125, credit: 0 },
      { account: '4515', debit: 0, credit: 500 },
      { account: '4598', debit: 500, credit: 0 },
    ])
    expect(debits).toBe(credits)
  })

  it('reads the direction off the cost lines beside the pair', () => {
    expect(patternDirection(supabaseShape)).toBe('expense')
  })

  it('takes only a pair of equal legs beside a cost line as a basis pair', () => {
    expect(patternReplayPlan(supabaseShape).rcPair).toMatchObject({ kind: 'non_eu_services', rate: 0.25 })
    for (const pattern of [
      // No cost line beside the pair: nothing to book the payment on.
      [
        { account: '4531', type: 'business', side: 'debit', ratio: 0.5 },
        { account: '4599', type: 'business', side: 'credit', ratio: 0.5 },
      ],
      // A cost booked straight on a basis account, with no offset.
      [
        { account: '4531', type: 'business', side: 'debit', ratio: 0.6 },
        { account: '6570', type: 'business', side: 'debit', ratio: 0.4 },
      ],
      // Legs of different size are not a statistic pair.
      [
        { account: '4531', type: 'business', side: 'debit', ratio: 0.5 },
        { account: '4598', type: 'business', side: 'credit', ratio: 0.2 },
        { account: '5420', type: 'business', side: 'debit', ratio: 0.3 },
      ],
    ] as LinePatternEntry[][]) {
      const plan = patternReplayPlan(pattern)
      expect(plan.rcPair).toBeNull()
      expect(plan.entries).toEqual(pattern)
    }
  })

  it('scales a pattern that is no pair but has lines on both sides to its net (crm#1746)', () => {
    // Legs of different size: no basis pair, but the lines still net to the
    // payment (0.5 + 0.3 - 0.2), not to their sum.
    const plan = patternReplayPlan([
      { account: '4531', type: 'business', side: 'debit', ratio: 0.5 },
      { account: '4598', type: 'business', side: 'credit', ratio: 0.2 },
      { account: '5420', type: 'business', side: 'debit', ratio: 0.3 },
    ])
    expect(plan.rcPair).toBeNull()
    expect(plan.netSide).toBe('debit')
    expect(plan.ratioScale).toBeCloseTo(1 / 0.6, 10)
    // Legs that cancel out book nothing for the payment: left as stored.
    expect(patternReplayPlan([
      { account: '4531', type: 'business', side: 'debit', ratio: 0.5 },
      { account: '4599', type: 'business', side: 'credit', ratio: 0.5 },
    ])).toMatchObject({ ratioScale: 1, netSide: null })
  })

  it('leaves an ordinary multi-line pattern exactly as before', () => {
    const domestic: LinePatternEntry[] = [
      { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
      { account: '6540', type: 'business', side: 'debit', ratio: 0.6 },
      { account: '5420', type: 'business', side: 'debit', ratio: 0.4 },
    ]
    expect(patternReplayPlan(domestic)).toEqual({ entries: domestic, ratioScale: 1, rcPair: null, netSide: null })
    const { lines } = replay(domestic, -1250)
    expect(lines).toEqual([
      { account: '2641', debit: 250, credit: 0 },
      { account: '6540', debit: 600, credit: 0 },
      { account: '5420', debit: 400, credit: 0 },
      { account: '1930', debit: 0, credit: 1250 },
    ])
  })
})

describe('a billing reference glued onto the name (crm#1552)', () => {
  const learnedFrom = (raw: string, overrides: Partial<CategorizationTemplate> = {}) =>
    makeCategorizationTemplate({
      id: 'tmpl-ms',
      counterparty_name: normalizeCounterpartyName(raw),
      counterparty_aliases: [raw.toLowerCase()],
      debit_account: '5420',
      credit_account: '1930',
      occurrence_count: 1,
      confidence: calculateConfidence(1),
      ...overrides,
    })
  const row = (raw: string) => makeTransaction({ merchant_name: null, description: raw, original_description: raw, amount: -351.28 })

  describe('referenceFreeKey', () => {
    it('drops a hyphen or hash glued reference that changes every charge', () => {
      expect(referenceFreeKey('Microsoft-G194')).toBe('microsoft')
      expect(referenceFreeKey('Microsoft-G187')).toBe('microsoft')
      expect(referenceFreeKey('MICROSOFT#G148769733,MSBILL.INFO,IE Kortköp'))
        .toBe(referenceFreeKey('MICROSOFT#G172227015,MSBILL.INFO,IE Kortköp'))
    })

    it('keeps names whose short code is identity, and names without one', () => {
      expect(referenceFreeKey('OK-Q8 BANK')).toBe(normalizeCounterpartyName('OK-Q8 BANK'))
      expect(referenceFreeKey('7-Eleven')).toBe(normalizeCounterpartyName('7-Eleven'))
      expect(referenceFreeKey('Telia Sverige AB')).toBe('telia sverige')
    })

    it('leaves the persisted key as it was', () => {
      expect(normalizeCounterpartyName('Microsoft-G194')).toBe('microsoftg194')
    })
  })

  describe('findCounterpartyTemplate', () => {
    it('finds the template learned from the name without a reference', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [learnedFrom('Microsoft AB')] })
      const match = await findCounterpartyTemplate(supabase as never, 'company-1', row('Microsoft-G194'))
      expect(match?.template.id).toBe('tmpl-ms')
      expect(match?.matchMethod).toBe('exact_normalized')
    })

    it('finds the template learned from another month\'s reference', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [learnedFrom('Microsoft-G140021900')] })
      const match = await findCounterpartyTemplate(supabase as never, 'company-1', row('Microsoft-G146870342'))
      expect(match?.template.id).toBe('tmpl-ms')
      expect(match?.matchMethod).toBe('exact_normalized')
    })

    it('finds a referenced template for the same name without a reference', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [learnedFrom('Microsoft-G140021900')] })
      const match = await findCounterpartyTemplate(supabase as never, 'company-1', row('MICROSOFT'))
      expect(match?.template.id).toBe('tmpl-ms')
    })

    it('never ties two names by the reference they share the shape of', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [learnedFrom('Adobe-G1234567')] })
      const match = await findCounterpartyTemplate(supabase as never, 'company-1', row('Microsoft-G7654321'))
      expect(match).toBeNull()
    })
  })

  describe('upsertCounterpartyTemplate', () => {
    const booked = {
      rule: null,
      debit_account: '5420',
      credit_account: '1930',
      risk_level: 'NONE' as const,
      confidence: 0.9,
      requires_review: false,
      default_private: false,
      vat_lines: [],
      description: 'Test',
    }

    it('counts next month\'s row on the template instead of starting a new one', async () => {
      const old = learnedFrom('Microsoft-G140021900')
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: null }) // by the row's key
      enqueue({ data: null }) // by the row's key as an alias
      enqueue({ data: null }) // by the reference-free key
      enqueue({ data: null }) // by the reference-free key as an alias
      enqueue({ data: [old] }) // the company's templates
      enqueue({ data: null }) // the update

      await upsertCounterpartyTemplate(supabase as never, 'company-1', row('Microsoft-G146870342'), booked, 'user_approved')

      expect(findCalls('categorization_templates', 'insert')).toHaveLength(0)
      const updates = findCalls('categorization_templates', 'update')
      expect(updates).toHaveLength(1)
      expect(updates[0][0]).toMatchObject({
        occurrence_count: 2,
        counterparty_aliases: ['microsoft-g140021900', 'microsoftg146870342', 'microsoft-g146870342'],
      })
    })
  })
})
