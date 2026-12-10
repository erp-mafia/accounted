import type { EntityType } from '@/types'

/**
 * The kontrolluppgifter a company of each legal form may owe that Accounted
 * does not make, each with the sentence by which Skatteverket says when it is
 * owed. Accounted makes the KU31 (utdelning) and KU20 (ränta på lån från
 * fysiska personer) files of an aktiebolag under Bolaget, and the
 * arbetsgivardeklaration covers what KU10 would otherwise report
 * (Skatteverket, KU10-KU19: "Du ska aldrig redovisa samma ersättningar både
 * i en individuppgift i arbetsgivardeklarationen och på en kontrolluppgift").
 * These are the others, for the reminder to name so that none is missed on
 * 31 January (SFL 24 kap. 1 §). Whether one is owed is the company's to tell
 * from its own affairs: the list says what each is for, never that it is due.
 *
 * Sources (Skatteverket, read 2026-12-09): the KU70, KU28, KU25/KU20, KU31
 * and KU32 pages under skatteverket.se/foretag/skatterochavdrag/
 * kontrolluppgifter and the investeraravdrag page.
 */
export interface KontrolluppgiftOutsideAccounted {
  /**
   * Skatteverket's name of the form, e.g. "KU70". What it reports is the
   * message settings_tax_form.ku_outside_subject_<ku in lower case>.
   */
  ku: 'KU20' | 'KU25' | 'KU28' | 'KU31' | 'KU32' | 'KU70'
  /**
   * Skatteverket's sentences on when it is owed, in its words and in the
   * page's order: a bulleted list joined with semicolons, "[...]" where the
   * page has other text between two sentences.
   */
  trigger: string
  /** The legal forms that can owe it. */
  forms: readonly EntityType[]
}

const KONTROLLUPPGIFTER_OUTSIDE_ACCOUNTED: readonly KontrolluppgiftOutsideAccounted[] = [
  {
    ku: 'KU31',
    trigger:
      'Observera att KU31 ska lämnas för utdelning från alla aktiebolag, alltså för utdelning från såväl avstämningsbolag som kupongbolag, samt även för utdelning från ekonomiska föreningar.',
    forms: ['ekonomisk_forening'],
  },
  {
    ku: 'KU20',
    trigger:
      'Kontrolluppgift ska lämnas av juridiska personer (ej av dödsbon). [...] Kontrolluppgift ska lämnas av den som har tillgodoräknat eller betalat ut räntan.',
    forms: ['ekonomisk_forening'],
  },
  {
    ku: 'KU70',
    trigger:
      'Du ska lämna KU70 om: royalty eller liknande ersättning har betalats till en enskild näringsidkare eller juridisk person; näringsbidrag har betalats ut till en enskild näringsidkare.',
    forms: ['aktiebolag', 'ekonomisk_forening', 'enskild_firma'],
  },
  {
    ku: 'KU28',
    trigger:
      'De företag som har tagit emot betalning för andelar i företaget från fysiska personer och som uppfyller villkoren för investeraravdrag ska lämna kontrolluppgift om investeraravdrag (KU28).',
    forms: ['aktiebolag', 'ekonomisk_forening'],
  },
  {
    ku: 'KU25',
    trigger:
      'Från och med inkomstår 2026 får man bara avdrag för ränteutgifter för lån som uppfyller kraven på säkerhet och maximal belåningsgrad. Kontrolluppgift ska endast lämnas för sådana ränteutgifter. [...] Andra juridiska personer än dödsbon ska lämna kontrolluppgift om de mottagit ränta.',
    forms: ['aktiebolag', 'ekonomisk_forening'],
  },
  {
    ku: 'KU32',
    trigger: 'Observera att när mottagaren av inlösenlikviden är fysisk person ska även KU32 lämnas.',
    forms: ['aktiebolag', 'ekonomisk_forening'],
  },
]

/** The kontrolluppgifter a company of `form` may owe that Accounted does not make. */
export function kontrolluppgifterOutsideAccounted(form: EntityType | null | undefined): KontrolluppgiftOutsideAccounted[] {
  if (!form) return []
  return KONTROLLUPPGIFTER_OUTSIDE_ACCOUNTED.filter((entry) => entry.forms.includes(form))
}
