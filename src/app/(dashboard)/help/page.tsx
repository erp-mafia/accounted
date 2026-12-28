'use client'

import { useState, useMemo } from 'react'
import { useTranslations } from 'next-intl'
import { HelpLink } from '@/components/ui/info-tooltip'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { Button } from '@/components/ui/button'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { SegmentedControl } from '@/components/ui/segmented-control'
import {
  ArrowTopRightOnSquareIcon,
  ChevronDownIcon,
  DocumentArrowDownIcon,
} from '@/components/icons'
import { cn } from '@/lib/utils'
import { SupportLink } from '@/components/ui/support-link'

/**
 * A glossary entry. The headword (`term`) is the Swedish term itself, the
 * word people meet at Skatteverket and their bank, so it stays Swedish in
 * both languages. Its everyday name and its explanation read the catalogue:
 * help.glossary_<id>_simple (when `hasSimple`) and help.glossary_<id>_definition.
 */
interface GlossaryTerm {
  term: string
  id: string
  hasSimple?: boolean
  category: 'skatt' | 'moms' | 'faktura' | 'bokföring' | 'bank' | 'företag'
  skatteverketUrl?: string
  relatedTerms?: string[]
}

const glossaryTerms: GlossaryTerm[] = [
  // Skatt
  {
    term: 'F-skatt',
    id: 'f_skatt',
    hasSimple: true,
    category: 'skatt',
    skatteverketUrl: 'https://www.skatteverket.se/foretag/foretagarguiden/foretagsformer/enskildnaringsverksamhet/fskatt.4.361dc8c15312eff6fd1f8a3.html',
    relatedTerms: ['Preliminärskatt', 'Restskatt', 'Egenavgifter'],
  },
  {
    term: 'Preliminärskatt',
    id: 'preliminarskatt',
    category: 'skatt',
    relatedTerms: ['F-skatt', 'Restskatt'],
  },
  {
    term: 'Egenavgifter',
    id: 'egenavgifter',
    hasSimple: true,
    category: 'skatt',
    skatteverketUrl: 'https://www.skatteverket.se/foretag/foretagarguiden/avgifterochegenavgifter/egenavgifter.4.361dc8c15312eff6fd1e5e7.html',
    relatedTerms: ['Enskild firma'],
  },
  {
    term: 'Restskatt',
    id: 'restskatt',
    category: 'skatt',
    relatedTerms: ['F-skatt', 'Preliminärskatt'],
  },
  {
    term: 'Schablonavdrag',
    id: 'schablonavdrag',
    hasSimple: true,
    category: 'skatt',
    skatteverketUrl: 'https://www.skatteverket.se/privat/skatter/arbeteochinkomst/avdrag.4.6efe6285127ab4f1d25800023187.html',
    relatedTerms: ['Avdrag', 'Hemmakontor'],
  },
  {
    term: 'NE-bilaga',
    id: 'ne_bilaga',
    category: 'skatt',
    skatteverketUrl: 'https://www.skatteverket.se/privat/deklaration/blanketter/inkomstochfastighetsdeklaration/blankett21.4.6efe6285127ab4f1d25800023142.html',
    relatedTerms: ['Enskild firma', 'Inkomstdeklaration'],
  },
  {
    term: 'Disponibelt',
    id: 'disponibelt',
    hasSimple: true,
    category: 'skatt',
  },
  // Moms
  {
    term: 'Moms',
    id: 'moms',
    hasSimple: true,
    category: 'moms',
    skatteverketUrl: 'https://www.skatteverket.se/foretag/moms.4.65fc817e1077c25b8328000206.html',
    relatedTerms: ['Momsperiod', 'Ingående moms', 'Utgående moms'],
  },
  {
    term: 'Momsperiod',
    id: 'momsperiod',
    hasSimple: true,
    category: 'moms',
    relatedTerms: ['Moms', 'Momsdeklaration'],
  },
  {
    term: 'Omvänd skattskyldighet',
    id: 'omvand_skattskyldighet',
    hasSimple: true,
    category: 'moms',
    skatteverketUrl: 'https://www.skatteverket.se/foretag/moms/saljavarortjanster/omvandskattskyldighetvidsaljandeinomeu.4.7be5268414bea0646940d0e.html',
    relatedTerms: ['EU-försäljning', 'Momsfri export'],
  },
  {
    term: 'Ingående moms',
    id: 'ingaende_moms',
    category: 'moms',
    relatedTerms: ['Utgående moms', 'Moms'],
  },
  {
    term: 'Utgående moms',
    id: 'utgaende_moms',
    category: 'moms',
    relatedTerms: ['Ingående moms', 'Moms'],
  },
  // Faktura
  {
    term: 'Förfallodag',
    id: 'forfallodag',
    category: 'faktura',
    relatedTerms: ['Dröjsmålsränta', 'Påminnelse'],
  },
  {
    term: 'OCR-nummer',
    id: 'ocr_nummer',
    category: 'faktura',
  },
  {
    term: 'Kreditfaktura',
    id: 'kreditfaktura',
    category: 'faktura',
    relatedTerms: ['Faktura'],
  },
  // Bank
  {
    term: 'Clearingnummer',
    id: 'clearingnummer',
    category: 'bank',
    relatedTerms: ['IBAN', 'BIC/SWIFT'],
  },
  {
    term: 'IBAN',
    id: 'iban',
    category: 'bank',
    relatedTerms: ['BIC/SWIFT', 'Clearingnummer'],
  },
  {
    term: 'BIC/SWIFT',
    id: 'bic_swift',
    category: 'bank',
    relatedTerms: ['IBAN'],
  },
  // Företag
  {
    term: 'Enskild firma',
    id: 'enskild_firma',
    hasSimple: true,
    category: 'företag',
    skatteverketUrl: 'https://www.skatteverket.se/foretag/foretagarguiden/foretagsformer/enskildnaringsverksamhet.4.361dc8c15312eff6fd1e5dc.html',
    relatedTerms: ['Aktiebolag', 'Egenavgifter', 'NE-bilaga'],
  },
  {
    term: 'Aktiebolag',
    id: 'aktiebolag',
    hasSimple: true,
    category: 'företag',
    skatteverketUrl: 'https://www.skatteverket.se/foretag/foretagarguiden/foretagsformer/aktiebolag.4.361dc8c15312eff6fd18a05.html',
    relatedTerms: ['Enskild firma', 'Bolagsskatt'],
  },
  {
    term: 'Organisationsnummer',
    id: 'organisationsnummer',
    category: 'företag',
  },
  {
    term: 'Eget utlägg',
    id: 'eget_utlagg',
    hasSimple: true,
    // help.glossary_eget_utlagg_definition names the buttons as they read
    // today, in both languages (inkorg.action_expense, inbox_workspace.payer_*,
    // supplier_invoices.register_invoice, nav.*): __tests__/help-utlagg-path.test.ts
    // pins each one, so a renamed button fails a test instead of leaving a
    // dead instruction (PH 201).
    category: 'bokföring',
    relatedTerms: ['Aktiebolag', 'Enskild firma'],
  },
]

/** A glossary entry with its texts read from the catalogue. */
type ResolvedTerm = GlossaryTerm & { simpleTerm?: string; definition: string }

const categoryConfig = {
  skatt: { labelKey: 'category_skatt' },
  moms: { labelKey: 'category_moms' },
  faktura: { labelKey: 'category_faktura' },
  bokföring: { labelKey: 'category_bokforing' },
  bank: { labelKey: 'category_bank' },
  företag: { labelKey: 'category_foretag' },
}

// One hairline row per term (convention 4): the term and its everyday name
// on one line, the definition, related terms and the Skatteverket link in the
// expanded fold. The category shows as the filter above, not as an icon tile
// on every row.
function TermRow({ term, isExpanded, onToggle }: { term: ResolvedTerm; isExpanded: boolean; onToggle: () => void }) {
  const t = useTranslations('help')

  return (
    <div className="border-b-hairline">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isExpanded}
        className="flex w-full items-center justify-between gap-4 px-1 py-3 text-left transition-colors duration-150 hover:bg-secondary/35"
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-sm font-medium">{term.term}</span>
          {term.simpleTerm && (
            <span className="truncate text-[13px] text-muted-foreground">{term.simpleTerm}</span>
          )}
        </span>
        <ChevronDownIcon
          className={cn(
            'h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150',
            isExpanded && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>

      {isExpanded && (
        <div className="space-y-3 px-1 pb-4 animate-fade-in">
          <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">
            {term.definition}
          </p>

          {term.relatedTerms && term.relatedTerms.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t('related_label')} {term.relatedTerms.join(', ')}
            </p>
          )}

          {term.skatteverketUrl && (
            <HelpLink href={term.skatteverketUrl}>
              {t('read_more_skv')}
              <ArrowTopRightOnSquareIcon className="h-3 w-3" />
            </HelpLink>
          )}
        </div>
      )}
    </div>
  )
}

// Quiet link row for the resources below the glossary: title with the muted
// description on the same line, hairline between rows.
const LINK_ROW_CLASS =
  'flex items-baseline gap-3 border-b-hairline px-1 py-3 text-sm text-foreground transition-colors duration-150 hover:bg-secondary/35 hover:text-foreground hover:no-underline'

export default function HelpPage() {
  const t = useTranslations('help')
  const tCommon = useTranslations('common')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null)
  const [expandedTerms, setExpandedTerms] = useState<Set<string>>(new Set())

  // The entries in the person's language, so the search matches what they read.
  const terms = useMemo<ResolvedTerm[]>(
    () =>
      glossaryTerms.map((entry) => ({
        ...entry,
        simpleTerm: entry.hasSimple ? t(`glossary_${entry.id}_simple`) : undefined,
        definition: t(`glossary_${entry.id}_definition`),
      })),
    [t],
  )

  const filteredTerms = useMemo(() => {
    return terms.filter((term) => {
      // Category filter
      if (selectedCategory && term.category !== selectedCategory) {
        return false
      }

      // Search filter
      if (searchQuery) {
        const query = searchQuery.toLowerCase()
        return (
          term.term.toLowerCase().includes(query) ||
          term.simpleTerm?.toLowerCase().includes(query) ||
          term.definition.toLowerCase().includes(query) ||
          term.relatedTerms?.some((r) => r.toLowerCase().includes(query))
        )
      }

      return true
    })
  }, [terms, searchQuery, selectedCategory])

  const toggleTerm = (termName: string) => {
    setExpandedTerms((prev) => {
      const next = new Set(prev)
      if (next.has(termName)) {
        next.delete(termName)
      } else {
        next.add(termName)
      }
      return next
    })
  }

  const categoryOptions = [
    { value: 'all', label: t('filter_all') },
    ...Object.entries(categoryConfig).map(([key, config]) => ({ value: key, label: t(config.labelKey) })),
  ]

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('title')}
        help={
          <HelpPopover>
            <p>{t('subtitle')}</p>
          </HelpPopover>
        }
      />

      {/* Toolbar: the category segments first, search at the right end (V7 list toolbars) */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="max-w-full overflow-x-auto">
          <SegmentedControl
            value={selectedCategory ?? 'all'}
            onChange={(value) => setSelectedCategory(value === 'all' ? null : value)}
            options={categoryOptions}
            aria-label={t('category_filter_label')}
          />
        </div>
        <ToolbarSearch
          placeholder={t('search_placeholder')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          aria-label={t('search_placeholder')}
          containerClassName={TOOLBAR_SEARCH_END_CLASS}
        />
      </div>

      {/* Terms list */}
      <div>
        {filteredTerms.length === 0 ? (
          // No hits: one muted line in the list, not a block.
          <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
            <span data-ph-mask="">{t('no_results', { query: searchQuery })}</span>
            {searchQuery && (
              <Button variant="link" onClick={() => setSearchQuery('')}>
                {tCommon('clear_search')}
              </Button>
            )}
          </div>
        ) : (
          <div className="stagger-enter">
            {filteredTerms.map((term) => (
              <TermRow
                key={term.term}
                term={term}
                isExpanded={expandedTerms.has(term.term)}
                onToggle={() => toggleTerm(term.term)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Document templates */}
      <section>
        <h2 className="flex items-center gap-2 px-1 pb-2 text-xs font-medium text-muted-foreground">
          {t('templates_title')}
          <HelpPopover className="shrink-0">{t('templates_subtitle')}</HelpPopover>
        </h2>
        <a href="/docs/arkivplan-mall.md" download className={LINK_ROW_CLASS}>
          <DocumentArrowDownIcon className="h-4 w-4 shrink-0 self-center text-muted-foreground" />
          <span className="shrink-0 font-medium">Arkivplan</span>
          <span className="truncate text-xs text-muted-foreground">
            {t('template_arkivplan_desc')}
          </span>
        </a>
        <a href="/docs/systemdokumentation-mall.md" download className={LINK_ROW_CLASS}>
          <DocumentArrowDownIcon className="h-4 w-4 shrink-0 self-center text-muted-foreground" />
          <span className="shrink-0 font-medium">Systemdokumentation</span>
          <span className="truncate text-xs text-muted-foreground">
            {t('template_systemdok_desc')}
          </span>
        </a>
      </section>

      {/* External resources */}
      <section>
        <h2 className="px-1 pb-2 text-xs font-medium text-muted-foreground">
          {t('external_resources_title')}
        </h2>
        <HelpLink
          href="https://www.skatteverket.se/foretag/foretagarguiden.4.361dc8c15312eff6fd1f87f.html"
          className={LINK_ROW_CLASS}
        >
          <ArrowTopRightOnSquareIcon className="h-4 w-4 shrink-0 self-center text-muted-foreground" />
          <span className="shrink-0 font-medium">Skatteverkets företagarguide</span>
          <span className="truncate text-xs text-muted-foreground">{t('external_skv_guide_desc')}</span>
        </HelpLink>
        <HelpLink href="https://www.verksamt.se/" className={LINK_ROW_CLASS}>
          <ArrowTopRightOnSquareIcon className="h-4 w-4 shrink-0 self-center text-muted-foreground" />
          <span className="shrink-0 font-medium">Verksamt.se</span>
          <span className="truncate text-xs text-muted-foreground">{t('external_verksamt_desc')}</span>
        </HelpLink>
      </section>

      {/* Support: one quiet line */}
      <section className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-sm">
        <span className="text-muted-foreground">{t('support_subtitle')}</span>
        <SupportLink variant="inline" subject="Fråga från hjälpsidan" />
      </section>
    </div>
  )
}
