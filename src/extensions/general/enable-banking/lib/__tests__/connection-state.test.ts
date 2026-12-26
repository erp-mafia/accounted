import { describe, it, expect } from 'vitest'
import {
  buildPageAttentionSentence as buildPageAttentionSentenceIn,
  getConnectionUiState,
  nextScheduledSyncFrom,
  offersAccountChoice,
  selectPageAttention,
  sortConnectionsByPrecedence,
  EXPIRY_WARNING_DAYS,
  STALE_SYNC_DAYS,
  PENDING_ABANDON_MS,
} from '../connection-state'
import { svSyncText } from './sync-text-sv'

const buildPageAttentionSentence = (
  attention: Parameters<typeof buildPageAttentionSentenceIn>[0],
  now: number,
) => buildPageAttentionSentenceIn(attention, now, svSyncText)

const NOW = new Date('2026-08-19T12:00:00Z').getTime()
const DAY_MS = 24 * 60 * 60 * 1000

function iso(offsetDays: number): string {
  return new Date(NOW + offsetDays * DAY_MS).toISOString()
}

function conn(overrides: {
  status?: string
  consent_expires?: string | null
  last_synced_at?: string | null
  created_at?: string
  bank_name?: string
  error_message?: string | null
  sunset?: 'switch' | 'import' | null
  paused?: 'subscription' | 'connector_key' | null
  renewal_closed?: 'switch' | 'import' | null
}) {
  return {
    status: 'active',
    consent_expires: iso(60),
    last_synced_at: iso(-1),
    created_at: iso(-30),
    bank_name: 'SEB',
    ...overrides,
  }
}

describe('getConnectionUiState', () => {
  it('maps DB statuses straight through', () => {
    expect(getConnectionUiState(conn({ status: 'pending_selection' }), NOW)).toBe('pending_selection')
    expect(getConnectionUiState(conn({ status: 'pending', created_at: new Date(NOW - 5000).toISOString() }), NOW)).toBe('pending')
    expect(getConnectionUiState(conn({ status: 'error' }), NOW)).toBe('error')
    expect(getConnectionUiState(conn({ status: 'expired' }), NOW)).toBe('expired')
  })

  it('treats a pending row older than the abandon window as an abandoned attempt', () => {
    const justStarted = new Date(NOW - 30 * 1000).toISOString()
    expect(getConnectionUiState(conn({ status: 'pending', created_at: justStarted }), NOW)).toBe('pending')
    const atWindow = new Date(NOW - PENDING_ABANDON_MS).toISOString()
    expect(getConnectionUiState(conn({ status: 'pending', created_at: atWindow }), NOW)).toBe('abandoned')
    const halfHour = new Date(NOW - 28 * 60 * 1000).toISOString()
    expect(getConnectionUiState(conn({ status: 'pending', created_at: halfHour }), NOW)).toBe('abandoned')
  })

  it('keeps a pending row pending when created_at is unknown', () => {
    const { created_at: _omit, ...row } = conn({ status: 'pending' })
    void _omit
    expect(getConnectionUiState(row, NOW)).toBe('pending')
  })

  it('classifies a healthy active row as active', () => {
    expect(getConnectionUiState(conn({}), NOW)).toBe('active')
  })

  it('flags consent expiring within the warning window', () => {
    expect(
      getConnectionUiState(conn({ consent_expires: iso(EXPIRY_WARNING_DAYS - 1) }), NOW),
    ).toBe('expiring')
    expect(
      getConnectionUiState(conn({ consent_expires: iso(EXPIRY_WARNING_DAYS + 1) }), NOW),
    ).toBe('active')
  })

  it('expiring beats stale on the same row', () => {
    expect(
      getConnectionUiState(
        conn({ consent_expires: iso(2), last_synced_at: iso(-10) }),
        NOW,
      ),
    ).toBe('expiring')
  })

  it('flags stale and never-synced active rows', () => {
    expect(
      getConnectionUiState(conn({ last_synced_at: iso(-STALE_SYNC_DAYS) }), NOW),
    ).toBe('stale')
    expect(
      getConnectionUiState(conn({ last_synced_at: iso(-(STALE_SYNC_DAYS - 1)) }), NOW),
    ).toBe('active')
    expect(getConnectionUiState(conn({ last_synced_at: null }), NOW)).toBe('never_synced')
  })

  it('handles a row with no consent date', () => {
    expect(getConnectionUiState(conn({ consent_expires: null }), NOW)).toBe('active')
  })
})

describe('the paused state (the company holds no bank_sync capability)', () => {
  it('outranks every state but sunset and an attempt still at the bank', () => {
    expect(getConnectionUiState(conn({ paused: 'subscription', last_synced_at: iso(-60) }), NOW)).toBe('paused')
    expect(getConnectionUiState(conn({ paused: 'subscription', status: 'expired' }), NOW)).toBe('paused')
    expect(getConnectionUiState(conn({ paused: 'subscription', status: 'error', error_message: 'x' }), NOW)).toBe('paused')
    expect(getConnectionUiState(conn({ paused: 'subscription', consent_expires: iso(2) }), NOW)).toBe('paused')
    expect(getConnectionUiState(conn({ paused: 'connector_key', status: 'pending_selection' }), NOW)).toBe('paused')
    expect(getConnectionUiState(conn({ paused: 'subscription', status: 'pending', created_at: iso(0) }), NOW)).toBe('pending')
    expect(getConnectionUiState(conn({ paused: 'subscription', sunset: 'switch' }), NOW)).toBe('sunset')
    expect(getConnectionUiState(conn({ paused: null, last_synced_at: iso(-60) }), NOW)).toBe('stale')
  })

  it('sorts paused rows right after sunset ones and makes them the page attention instead of "stale"', () => {
    const rows = [
      conn({ bank_name: 'Healthy' }),
      conn({ bank_name: 'Svea', paused: 'subscription', last_synced_at: iso(-60) }),
      conn({ bank_name: 'Gone', sunset: 'switch' }),
    ]
    expect(sortConnectionsByPrecedence(rows, NOW).map((r) => r.bank_name)).toEqual(['Gone', 'Svea', 'Healthy'])
    const pausedOnly = [conn({ bank_name: 'Svea', paused: 'subscription', last_synced_at: iso(-60) })]
    expect(selectPageAttention(pausedOnly, NOW)).toMatchObject({ state: 'paused', connection: { bank_name: 'Svea' } })
  })

  it('says the syncs are paused and why, never "kör Synka"', () => {
    const hosted = selectPageAttention([conn({ bank_name: 'Svea Bank', paused: 'subscription', last_synced_at: iso(-60) })], NOW)!
    expect(buildPageAttentionSentence(hosted, NOW)).toBe(
      'Svea Bank: synkningen är pausad eftersom abonnemanget saknas. Uppgradera för att hämta transaktioner igen.',
    )
    const selfHosted = selectPageAttention([conn({ bank_name: 'SEB', paused: 'connector_key' })], NOW)!
    expect(buildPageAttentionSentence(selfHosted, NOW)).toBe(
      'SEB: synkningen är pausad eftersom connector-nyckeln saknas. Lägg in nyckeln för att hämta transaktioner igen.',
    )
  })
})

describe('the sunset state (the Enable Banking feed has ended)', () => {
  it('outranks every other state of a row, except an attempt still at the bank', () => {
    expect(getConnectionUiState(conn({ sunset: 'switch' }), NOW)).toBe('sunset')
    expect(getConnectionUiState(conn({ sunset: 'import', status: 'expired' }), NOW)).toBe('sunset')
    expect(getConnectionUiState(conn({ sunset: 'switch', status: 'error', error_message: 'x' }), NOW)).toBe('sunset')
    expect(getConnectionUiState(conn({ sunset: 'switch', consent_expires: iso(2) }), NOW)).toBe('sunset')
    expect(getConnectionUiState(conn({ sunset: 'switch', status: 'pending_selection' }), NOW)).toBe('sunset')
    expect(getConnectionUiState(conn({ sunset: 'switch', status: 'pending', created_at: iso(0) }), NOW)).toBe('pending')
    expect(getConnectionUiState(conn({ sunset: null }), NOW)).toBe('active')
  })

  it('sorts sunset rows first and makes them the page attention, worst first', () => {
    const rows = [conn({ bank_name: 'Healthy' }), conn({ bank_name: 'Errored', status: 'error' }), conn({ bank_name: 'Gone', sunset: 'switch' })]
    expect(sortConnectionsByPrecedence(rows, NOW).map((r) => r.bank_name)).toEqual(['Gone', 'Errored', 'Healthy'])
    expect(selectPageAttention(rows, NOW)).toMatchObject({ state: 'sunset', connection: { bank_name: 'Gone' } })
  })

  it('says the old provider has stopped and offers the switch, or the file import for a bank the new one does not reach', () => {
    const covered = selectPageAttention([conn({ bank_name: 'Swedbank', sunset: 'switch' })], NOW)!
    expect(buildPageAttentionSentence(covered, NOW)).toBe(
      'Swedbank: den gamla bankkopplingen har upphört och hämtar inga transaktioner. Byt till ny koppling för att fortsätta.',
    )
    const uncovered = selectPageAttention([conn({ bank_name: 'Wise', sunset: 'import' })], NOW)!
    expect(buildPageAttentionSentence(uncovered, NOW)).toBe(
      'Wise: den gamla bankkopplingen har upphört, och banken nås inte ännu genom den nya leverantören. Importera kontoutdrag som fil (SIE eller CSV) tills vidare.',
    )
  })

  it('offers no account choice and no next scheduled sync for a row whose feed has ended', () => {
    const savingsOff = { uid: 'b', name: 'Sparkonto', iban: 'SE2', enabled: false }
    expect(offersAccountChoice(conn({}), [savingsOff], NOW)).toBe(true)
    expect(offersAccountChoice(conn({ sunset: 'switch' }), [savingsOff], NOW)).toBe(false)
    expect(nextScheduledSyncFrom(conn({ sunset: 'import' }), NOW)).toBeNull()
  })
})

describe('renewals closed (the switch campaign is on, before its deadline)', () => {
  it('keeps the state: the feed runs until the consent ends', () => {
    expect(getConnectionUiState(conn({ renewal_closed: 'switch', status: 'expired' }), NOW)).toBe('expired')
    expect(getConnectionUiState(conn({ renewal_closed: 'switch', consent_expires: iso(2) }), NOW)).toBe('expiring')
    expect(getConnectionUiState(conn({ renewal_closed: 'import' }), NOW)).toBe('active')
  })

  it('points an expired consent at the switch, or the file import, never at a renewal', () => {
    const covered = selectPageAttention([conn({ bank_name: 'Swedbank', status: 'expired', renewal_closed: 'switch' })], NOW)!
    expect(buildPageAttentionSentence(covered, NOW)).toBe(
      'Swedbank: PSD2-samtycket har löpt ut, och den gamla bankkopplingen tar inte emot förnyelser. Byt till ny koppling för att återuppta synkroniseringen.',
    )
    const uncovered = selectPageAttention([conn({ bank_name: 'Wise', status: 'expired', renewal_closed: 'import' })], NOW)!
    expect(buildPageAttentionSentence(uncovered, NOW)).toBe(
      'Wise: PSD2-samtycket har löpt ut, och den gamla bankkopplingen tar inte emot förnyelser. Importera kontoutdrag som fil (SIE eller CSV) tills vidare.',
    )
  })

  it('points an expiring consent at the switch, or the file import once it has run out', () => {
    const covered = selectPageAttention([conn({ bank_name: 'SEB', consent_expires: iso(2), renewal_closed: 'switch' })], NOW)!
    expect(buildPageAttentionSentence(covered, NOW)).toBe(
      'SEB: samtycket går ut om 2 dagar, och den gamla bankkopplingen tar inte emot förnyelser. Byt till ny koppling för att undvika avbrott i synkroniseringen.',
    )
    const uncovered = selectPageAttention([conn({ bank_name: 'Wise', consent_expires: iso(1), renewal_closed: 'import' })], NOW)!
    expect(buildPageAttentionSentence(uncovered, NOW)).toBe(
      'Wise: samtycket går ut om 1 dag, och den gamla bankkopplingen tar inte emot förnyelser. Importera kontoutdrag som fil (SIE eller CSV) när det har gått ut.',
    )
  })

  it('offers a failed connection the retry and the way on, never a renewal', () => {
    const covered = selectPageAttention([conn({ bank_name: 'SEB', status: 'error', renewal_closed: 'switch' })], NOW)!
    expect(buildPageAttentionSentence(covered, NOW)).toBe('SEB: anslutningen har ett fel. Försök igen eller byt till ny koppling.')
    const uncovered = selectPageAttention([conn({ bank_name: 'Wise', status: 'error', renewal_closed: 'import' })], NOW)!
    expect(buildPageAttentionSentence(uncovered, NOW)).toBe('Wise: anslutningen har ett fel. Försök igen eller importera kontoutdrag som fil.')
  })

  it('still offers the renewal while renewals are open', () => {
    const expired = selectPageAttention([conn({ bank_name: 'SEB', status: 'expired', renewal_closed: null })], NOW)!
    expect(buildPageAttentionSentence(expired, NOW)).toBe(
      'SEB: PSD2-samtycket har löpt ut. Förnya samtycket för att återuppta synkroniseringen.',
    )
  })
})

describe('sortConnectionsByPrecedence', () => {
  it('orders pending_selection, pending, error, expired, expiring, active', () => {
    const rows = [
      conn({ bank_name: 'Healthy' }),
      conn({ bank_name: 'Expiring', consent_expires: iso(2) }),
      conn({ bank_name: 'Expired', status: 'expired' }),
      conn({ bank_name: 'Errored', status: 'error' }),
      conn({ bank_name: 'InFlight', status: 'pending' }),
      conn({ bank_name: 'PickAccounts', status: 'pending_selection' }),
    ]
    expect(sortConnectionsByPrecedence(rows, NOW).map((r) => r.bank_name)).toEqual([
      'PickAccounts',
      'InFlight',
      'Errored',
      'Expired',
      'Expiring',
      'Healthy',
    ])
  })

  it('breaks ties by newest created_at first and does not mutate the input', () => {
    const older = conn({ bank_name: 'Older', created_at: iso(-100) })
    const newer = conn({ bank_name: 'Newer', created_at: iso(-1) })
    const rows = [older, newer]
    const sorted = sortConnectionsByPrecedence(rows, NOW)
    expect(sorted.map((r) => r.bank_name)).toEqual(['Newer', 'Older'])
    expect(rows[0]).toBe(older)
  })
})

describe('selectPageAttention', () => {
  it('returns null when every connection is healthy or has no attention state', () => {
    expect(selectPageAttention([conn({})], NOW)).toBeNull()
    expect(selectPageAttention([conn({ status: 'pending_selection' })], NOW)).toBeNull()
    expect(selectPageAttention([], NOW)).toBeNull()
  })

  it('picks the worst state: error beats expired beats expiring beats stale', () => {
    const errored = conn({ bank_name: 'Errored', status: 'error' })
    const expired = conn({ bank_name: 'Expired', status: 'expired' })
    const expiring = conn({ bank_name: 'Expiring', consent_expires: iso(2) })
    const stale = conn({ bank_name: 'Stale', last_synced_at: iso(-10) })

    expect(selectPageAttention([stale, expiring, expired, errored], NOW)?.connection.bank_name).toBe('Errored')
    expect(selectPageAttention([stale, expiring, expired], NOW)?.connection.bank_name).toBe('Expired')
    expect(selectPageAttention([stale, expiring], NOW)?.connection.bank_name).toBe('Expiring')
    expect(selectPageAttention([stale], NOW)?.state).toBe('stale')
  })
})

describe('buildPageAttentionSentence', () => {
  it('names the bank and the state', () => {
    const attention = selectPageAttention([conn({ status: 'expired' })], NOW)!
    expect(buildPageAttentionSentence(attention, NOW)).toBe(
      'SEB: PSD2-samtycket har löpt ut. Förnya samtycket för att återuppta synkroniseringen.',
    )
  })

  it('counts days for the expiring state with singular/plural', () => {
    const one = selectPageAttention([conn({ consent_expires: iso(1) })], NOW)!
    expect(buildPageAttentionSentence(one, NOW)).toContain('går ut om 1 dag.')
    const five = selectPageAttention([conn({ consent_expires: iso(5) })], NOW)!
    expect(buildPageAttentionSentence(five, NOW)).toContain('går ut om 5 dagar.')
  })

  it('counts days since sync for the stale state', () => {
    const attention = selectPageAttention([conn({ last_synced_at: iso(-10) })], NOW)!
    expect(buildPageAttentionSentence(attention, NOW)).toContain('ingen synkning på 10 dagar')
  })

  it('tells the user to start over for an abandoned attempt, and a fresh attempt earns no sentence', () => {
    const stale = new Date(NOW - PENDING_ABANDON_MS - 1000).toISOString()
    const attention = selectPageAttention(
      [conn({ status: 'pending', created_at: stale, bank_name: 'Handelsbanken' })],
      NOW,
    )!
    expect(attention.state).toBe('abandoned')
    expect(buildPageAttentionSentence(attention, NOW)).toBe(
      'Handelsbanken: anslutningen slutfördes inte hos banken. Starta bankkopplingen på nytt och slutför alla steg direkt.',
    )
    const fresh = new Date(NOW - 5000).toISOString()
    expect(selectPageAttention([conn({ status: 'pending', created_at: fresh })], NOW)).toBeNull()
  })
})

describe('offersAccountChoice (crm#1097)', () => {
  const main = { uid: 'a', name: 'Företagskonto', iban: 'SE1', enabled: true }
  const savingsOff = { uid: 'b', name: 'Sparkonto', iban: 'SE2', enabled: false }
  const cardOff = { uid: 'c', name: 'SVEA_MQ_Debit_B2B', enabled: false }
  const claimedOff = { uid: 'd', iban: 'SE3', enabled: false, claimed_by_company_id: 'company-b' }

  it('offers nothing for the reported shape: every own account syncs, the card account is off', () => {
    // The card account mirrors the main account and can never be switched
    // on: an action beside it would open a picker where it cannot be ticked.
    expect(offersAccountChoice(conn({}), [main, cardOff], NOW)).toBe(false)
  })

  it('offers "Välj konton" when an ordinary account of this company does not sync', () => {
    expect(offersAccountChoice(conn({}), [main, savingsOff], NOW)).toBe(true)
    expect(offersAccountChoice(conn({}), [main, savingsOff, cardOff, claimedOff], NOW)).toBe(true)
    // Expiring, stale and never-synced rows can still save a selection.
    expect(offersAccountChoice(conn({ consent_expires: iso(2) }), [savingsOff], NOW)).toBe(true)
    expect(offersAccountChoice(conn({ last_synced_at: iso(-10) }), [savingsOff], NOW)).toBe(true)
    expect(offersAccountChoice(conn({ last_synced_at: null }), [savingsOff], NOW)).toBe(true)
  })

  it('never offers it for an account another company books or a card account, on or off', () => {
    expect(offersAccountChoice(conn({}), [main, claimedOff], NOW)).toBe(false)
    expect(offersAccountChoice(conn({}), [main, { ...cardOff, enabled: true }], NOW)).toBe(false)
    expect(offersAccountChoice(conn({}), [main], NOW)).toBe(false)
    expect(offersAccountChoice(conn({}), [], NOW)).toBe(false)
  })

  it('adds no second one where the primary action already is "Välj konton"', () => {
    expect(offersAccountChoice(conn({ error_message: 'Synkningen har stannat.' }), [savingsOff], NOW)).toBe(false)
    expect(offersAccountChoice(conn({ status: 'pending_selection' }), [savingsOff], NOW)).toBe(false)
  })

  it('offers no choice the save refuses: expired, failed or unfinished connections', () => {
    // The selection save accepts only pending_selection and active rows.
    for (const status of ['expired', 'error', 'pending', 'revoked']) {
      expect(offersAccountChoice(conn({ status }), [savingsOff], NOW)).toBe(false)
    }
  })
})

describe('nextScheduledSyncFrom (crm#1097)', () => {
  // The picker's line for an account switched on later: from which date the
  // next scheduled sync (the cron's own window) fetches it.
  const imported = (overrides: Parameters<typeof conn>[0] = {}) => ({
    ...conn(overrides),
    initial_sync_completed_at: iso(-30),
  })

  it('is about a week back on a healthy connection: no history from the connection start', () => {
    expect(nextScheduledSyncFrom(imported(), NOW)).toBe('2026-08-12')
    // Expiring still syncs on schedule until the consent runs out.
    expect(nextScheduledSyncFrom(imported({ consent_expires: iso(2) }), NOW)).toBe('2026-08-12')
  })

  it('covers the gap since the last sync on a stale connection', () => {
    expect(nextScheduledSyncFrom(imported({ last_synced_at: iso(-20) }), NOW)).toBe('2026-07-29')
  })

  it('is the first import\'s 90 days while that import is still owed', () => {
    expect(nextScheduledSyncFrom({ ...conn({}), initial_sync_completed_at: null }, NOW)).toBe('2026-05-21')
    expect(nextScheduledSyncFrom(conn({ last_synced_at: null }), NOW)).toBe('2026-05-21')
  })

  it('is the saved start date while the first import is still owed', () => {
    expect(nextScheduledSyncFrom({ ...conn({}), initial_sync_completed_at: null, initial_sync_requested_from: '2026-01-01' }, NOW))
      .toBe('2026-01-01')
  })

  it('says nothing where no scheduled sync comes next', () => {
    // A stopped sync is run right after the save (BankingSettingsPanel), with its own window.
    expect(nextScheduledSyncFrom(imported({ error_message: 'Synkningen har stannat.' }), NOW)).toBeNull()
    // A waiting connection runs its own first import; the others cannot save.
    for (const status of ['pending_selection', 'expired', 'error', 'pending', 'revoked']) {
      expect(nextScheduledSyncFrom(imported({ status }), NOW)).toBeNull()
    }
  })
})

describe('needs_configuration (sync stopped on a stale account selection)', () => {
  const advice = 'Banksynkningen har stannat: kontovalet behöver sparas om.'

  it('derives it from a stored message on an active row, ahead of an expiring consent', () => {
    expect(getConnectionUiState(conn({ error_message: advice }), NOW)).toBe('needs_configuration')
    expect(getConnectionUiState(conn({ error_message: advice, consent_expires: iso(2) }), NOW)).toBe('needs_configuration')
    expect(getConnectionUiState(conn({ error_message: null }), NOW)).toBe('active')
    expect(getConnectionUiState(conn({ status: 'error', error_message: advice }), NOW)).toBe('error')
  })

  it('earns the page sentence over an expiring consent, pointing at the account picker', () => {
    const stopped = conn({ bank_name: 'SEB', error_message: advice })
    const expiring = conn({ bank_name: 'Nordea', consent_expires: iso(2) })
    const attention = selectPageAttention([expiring, stopped], NOW)
    expect(attention).toEqual({ state: 'needs_configuration', connection: stopped })
    expect(buildPageAttentionSentence(attention!, NOW)).toBe(
      'SEB: synkningen har stannat. Öppna Välj konton och spara kontovalet igen.',
    )
  })
})
