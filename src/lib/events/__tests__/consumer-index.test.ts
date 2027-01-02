/**
 * The consumer index (lib/events/consumer-index.ts) is kept by hand; these
 * tests keep it fresh against what lib/init really subscribes, and keep the
 * event bus's import graph down to it.
 *
 * - The index equals subscriptions.fixture.json (event type to consumers, in
 *   dispatch order), which subscriptions.test.ts pins to the subscriptions
 *   ensureInitialized() wires.
 * - It equals the declared consumers directly too: EVENT_CONSUMERS and one
 *   consumer per extension with handlers. The extensions are the ones in the
 *   repository, not this run's generated list: CI enables none, and the bus
 *   goes by the index when it decides whether an event waits for them.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadShippedExtensions } from '@/tests/shipped-extensions'
import type { EventConsumer } from '@/lib/events/consumers'
import {
  ASYNC_CONSUMER_SWITCHES,
  EVENT_CONSUMER_INDEX,
  EXTENSIONS_WITHOUT_EVENTS,
  INLINE_ONLY_CONSUMERS,
  eventDelivery,
  eventOutboxMode,
  isIndexedConsumer,
  outboxConsumerIds,
  outboxSwitchedConsumerIds,
} from '@/lib/events/consumer-index'

type Table = Record<string, string[]>

const sorted = (table: Readonly<Record<string, readonly string[]>>): Table =>
  Object.fromEntries(Object.keys(table).sort().map((type) => [type, [...table[type]]]))

function fixture(): Table {
  return JSON.parse(readFileSync(join(__dirname, 'subscriptions.fixture.json'), 'utf8')) as Table
}

/** Which consumers each type has, whatever their order: that is the fixture's to hold. */
const unordered = (table: Readonly<Record<string, readonly string[]>>): Table =>
  Object.fromEntries(Object.entries(sorted(table)).map(([type, ids]) => [type, ids.sort()]))

/** Each extension in the repository with its event consumer, if any, but for the example to copy, which the index leaves out. */
async function extensionsAndConsumers() {
  const { extensionEventConsumer } = await import('@/lib/extensions/registry')
  const extensions = (await loadShippedExtensions()).filter((extension) => extension.id !== 'example-logger')
  return extensions.map((extension) => ({ id: extension.id, consumer: extensionEventConsumer(extension) }))
}

describe('event consumer index', () => {
  it('equals the characterised subscriptions (subscriptions.fixture.json), consumers in dispatch order', () => {
    expect(
      sorted(EVENT_CONSUMER_INDEX as Record<string, readonly string[]>),
      'the consumer index drifted from the consumers lib/init subscribes: update lib/events/consumer-index.ts with the fixture',
    ).toEqual(sorted(fixture()))
  })

  it('equals the declared consumers: EVENT_CONSUMERS, and one per extension with event handlers', async () => {
    const { EVENT_CONSUMERS } = await import('@/lib/composition/event-consumers')
    const ofExtensions = (await extensionsAndConsumers()).map(({ consumer }) => consumer)
    const declared: Table = {}
    for (const consumer of [...EVENT_CONSUMERS, ...ofExtensions.filter((c): c is EventConsumer => c !== null)]) {
      for (const type of consumer.eventTypes) (declared[type] ??= []).push(consumer.id)
    }
    expect(unordered(declared)).toEqual(unordered(EVENT_CONSUMER_INDEX as Record<string, readonly string[]>))
  }, 120_000)

  it('keeps event-log inline: it is never an outbox consumer', () => {
    expect([...INLINE_ONLY_CONSUMERS]).toEqual(['event-log'])
    for (const type of Object.keys(EVENT_CONSUMER_INDEX)) {
      expect(outboxConsumerIds(type)).not.toContain('event-log')
    }
  })

  it('gives each event type its outbox consumers: the index without event-log and without extensions not enabled', async () => {
    const { ENABLED_EXTENSION_IDS } = await import('@/lib/extensions/_generated/enabled-extensions')
    for (const [type, ids] of Object.entries(EVENT_CONSUMER_INDEX)) {
      expect(outboxConsumerIds(type), type).toEqual(
        (ids ?? []).filter((id) => id !== 'event-log' && (!id.startsWith('ext:') || ENABLED_EXTENSION_IDS.has(id.slice(4)))),
      )
    }
    expect(outboxConsumerIds('supplier_invoice.registered')).toEqual([
      'supplier-invoice-retro-match',
      'attest-notify',
      'webhooks',
      'suggestion-detectors',
    ])
    expect(outboxConsumerIds('transaction.synced')).toEqual(['inbox-bank-match', 'forecast-realise'])
    expect(outboxConsumerIds('bank_connection.revoked')).toEqual([])
    expect(outboxConsumerIds('journal_entry.drafted')).toEqual([])
  })

  it('knows every extension that reacts to no event', async () => {
    const withoutEvents = (await extensionsAndConsumers()).filter(({ consumer }) => consumer === null)
    expect([...EXTENSIONS_WITHOUT_EVENTS].sort()).toEqual(withoutEvents.map(({ id }) => id).sort())
  }, 120_000)

  it('answers whether a consumer is indexed for a type', () => {
    expect(isIndexedConsumer('supplier_invoice.registered', 'attest-notify')).toBe(true)
    expect(isIndexedConsumer('supplier_invoice.registered', 'event-log')).toBe(true)
    expect(isIndexedConsumer('invoice.created', 'attest-notify')).toBe(false)
    expect(isIndexedConsumer('journal_entry.drafted', 'event-log')).toBe(false)
  })
})

describe('which events wait for the extensions', () => {
  afterEach(() => {
    vi.doUnmock('@/lib/extensions/_generated/enabled-extensions')
    vi.resetModules()
  })

  it('with every extension enabled, exactly those one of them has a handler for', async () => {
    const extensions = await extensionsAndConsumers()
    const handled = new Set<string>(extensions.flatMap(({ consumer }) => consumer?.eventTypes ?? []))
    expect(handled).toContain('invoice.paid')

    vi.resetModules()
    vi.doMock('@/lib/extensions/_generated/enabled-extensions', () => ({
      ENABLED_EXTENSION_IDS: new Set(extensions.map(({ id }) => id)),
    }))
    const index = await import('@/lib/events/consumer-index')
    for (const type of new Set([...handled, ...Object.keys(EVENT_CONSUMER_INDEX), 'journal_entry.drafted'])) {
      expect(index.reachesExtension(type), type).toBe(handled.has(type))
    }
  }, 120_000)
})

describe('an enabled extension the index does not know', () => {
  afterEach(() => {
    vi.doUnmock('@/lib/extensions/_generated/enabled-extensions')
    vi.resetModules()
  })

  it('may react to any event, so every event waits for the extensions', async () => {
    vi.resetModules()
    vi.doMock('@/lib/extensions/_generated/enabled-extensions', () => ({
      ENABLED_EXTENSION_IDS: new Set(['email', 'an-extension-of-a-fork']),
    }))
    const index = await import('@/lib/events/consumer-index')
    expect(index.reachesExtension('journal_entry.committed')).toBe(true)
    expect(index.reachesExtension('journal_entry.drafted')).toBe(true)
  })
})

describe('outbox consumers of an extension that is not enabled', () => {
  afterEach(() => {
    vi.doUnmock('@/lib/extensions/_generated/enabled-extensions')
    vi.resetModules()
  })

  it('leaves the extension consumer out', async () => {
    vi.resetModules()
    vi.doMock('@/lib/extensions/_generated/enabled-extensions', () => ({ ENABLED_EXTENSION_IDS: new Set<string>() }))
    const index = await import('@/lib/events/consumer-index')
    expect(index.outboxConsumerIds('credit_note.created')).toEqual(['webhooks'])
    expect(index.outboxConsumerIds('document.classified')).toEqual([])
    expect(index.reachesExtension('credit_note.created')).toBe(false)
  })
})

describe('eventOutboxMode', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('is off unless EVENT_OUTBOX_MODE says shadow', () => {
    vi.stubEnv('EVENT_OUTBOX_MODE', undefined)
    expect(eventOutboxMode()).toBe('off')
    for (const value of ['', 'off', 'on', 'async', 'true', 'shadowing']) {
      vi.stubEnv('EVENT_OUTBOX_MODE', value)
      expect(eventOutboxMode(), value).toBe('off')
    }
    for (const value of ['shadow', ' Shadow ', 'SHADOW']) {
      vi.stubEnv('EVENT_OUTBOX_MODE', value)
      expect(eventOutboxMode(), value).toBe('shadow')
    }
  })
})

describe('per-consumer delivery switches (step E3)', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('switches webhooks only, by EVENT_DELIVERY_WEBHOOKS', () => {
    expect(ASYNC_CONSUMER_SWITCHES).toEqual({ webhooks: 'EVENT_DELIVERY_WEBHOOKS' })
  })

  it('is inline unless the switch says outbox, and always inline for a consumer without a switch', () => {
    vi.stubEnv('EVENT_DELIVERY_WEBHOOKS', undefined)
    expect(eventDelivery('webhooks')).toBe('inline')
    expect(outboxSwitchedConsumerIds()).toEqual([])
    for (const value of ['', 'inline', 'off', 'on', 'async', 'true', 'outboxes']) {
      vi.stubEnv('EVENT_DELIVERY_WEBHOOKS', value)
      expect(eventDelivery('webhooks'), value).toBe('inline')
    }
    for (const value of ['outbox', ' Outbox ', 'OUTBOX']) {
      vi.stubEnv('EVENT_DELIVERY_WEBHOOKS', value)
      expect(eventDelivery('webhooks'), value).toBe('outbox')
    }
    expect(outboxSwitchedConsumerIds()).toEqual(['webhooks'])
    for (const consumerId of ['event-log', 'attest-notify', 'ext:stripe', 'toString', '__proto__']) {
      expect(eventDelivery(consumerId), consumerId).toBe('inline')
    }
  })

  it('switches exactly the consumers the dispatcher can run (ASYNC_EVENT_CONSUMERS), each an outbox consumer', async () => {
    const { ASYNC_EVENT_CONSUMERS } = await import('@/lib/composition/async-event-consumers')
    expect(ASYNC_EVENT_CONSUMERS.map((consumer) => consumer.id).sort()).toEqual(Object.keys(ASYNC_CONSUMER_SWITCHES).sort())
    for (const consumer of ASYNC_EVENT_CONSUMERS) {
      expect(INLINE_ONLY_CONSUMERS.has(consumer.id)).toBe(false)
      for (const type of consumer.eventTypes) expect(outboxConsumerIds(type), type).toContain(consumer.id)
    }
  }, 60_000)

  it('declares each async consumer once: EVENT_CONSUMERS lists the same object', async () => {
    const { ASYNC_EVENT_CONSUMERS } = await import('@/lib/composition/async-event-consumers')
    const { EVENT_CONSUMERS } = await import('@/lib/composition/event-consumers')
    for (const consumer of ASYNC_EVENT_CONSUMERS) {
      expect(EVENT_CONSUMERS.filter((c) => c.id === consumer.id)).toEqual([consumer])
      expect(EVENT_CONSUMERS.find((c) => c.id === consumer.id)).toBe(consumer)
    }
  }, 60_000)
})

describe('the event bus import graph', () => {
  /** The module specifiers a source file imports, statically or dynamically. */
  function importsOf(relativePath: string): string[] {
    const source = readFileSync(join(__dirname, '..', relativePath), 'utf8')
    return [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]!).sort()
  }

  it('bus.ts imports the consumer index and its old leaves only: no composition, handler or init module', () => {
    expect(importsOf('bus.ts')).toEqual([
      './consumer-index',
      './types',
      '@/lib/global-singleton',
      '@/lib/initialized',
      '@/lib/logger',
    ])
  })

  it('the consumer index imports only types and the generated list of enabled extension ids', () => {
    expect(importsOf('consumer-index.ts')).toEqual(['./types', '@/lib/extensions/_generated/enabled-extensions'])
  })

  it('the outbox dispatcher reaches the async consumers only, never the full consumer list or lib/init', () => {
    const imports = importsOf('outbox-dispatcher.ts')
    expect(imports.filter((specifier) => specifier.startsWith('@/lib/composition/'))).toEqual([
      '@/lib/composition/async-event-consumers',
    ])
    expect(imports.some((specifier) => /lib\/init(ialized)?$|\/bus$|\/handlers\//.test(specifier))).toBe(false)
  })
})
