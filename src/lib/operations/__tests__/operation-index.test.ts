import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { operationIndexRows } from '@/scripts/generate-operation-index'
import { builtOperationIndex, type OperationIndexRow } from '../built-operation-index'
import { operationIndexData } from '../indexed-operation'
import { ALL_INDEXED_OPERATIONS, INDEXED_OPERATIONS } from '../operation-index'
import { ALL_OPERATIONS, OPERATIONS } from '../registry'

// What a production server runs on (the rows a build wrote down) against what
// everything else runs on (the registry). The rows import every operation
// file, which takes a while.
describe('the operation index a build writes', { timeout: 180_000 }, () => {
  let rows: OperationIndexRow[]
  let built: ReturnType<typeof builtOperationIndex>

  beforeAll(async () => {
    rows = await operationIndexRows()
    const files = [...new Set(rows.map(([, file]) => file))]
    built = builtOperationIndex(
      // As the build writes them and a server reads them back.
      JSON.parse(JSON.stringify(rows)),
      Object.fromEntries(files.map((file) => [file, () => import(`../${file}.ts`)])),
    )
  }, 180_000)

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('has every operation of the registry, in its order, served or not', () => {
    expect(built.ALL_INDEXED_OPERATIONS.map((op) => op.id)).toEqual(ALL_OPERATIONS.map((op) => op.id))
    expect(built.INDEXED_OPERATIONS.map((op) => op.id)).toEqual(OPERATIONS.map((op) => op.id))
    expect(INDEXED_OPERATIONS.map((op) => op.id)).toEqual(OPERATIONS.map((op) => op.id))
  })

  it('says the same of each as the index made from the registry', () => {
    const entries = (operations: typeof ALL_INDEXED_OPERATIONS) => operations.map(({ load: _load, ...data }) => data)
    expect(entries(built.ALL_INDEXED_OPERATIONS)).toStrictEqual(entries(ALL_INDEXED_OPERATIONS))
  })

  it('loads the very operation the registry holds', async () => {
    const loaded = await Promise.all(built.ALL_INDEXED_OPERATIONS.map((op) => op.load()))
    loaded.forEach((op, i) => expect(op).toBe(ALL_OPERATIONS[i]))
  })

  // The container image is built once, with placeholder settings that are
  // filled in when it starts: what an entry says may not depend on a setting
  // or on the day it was written. The switches are read when a server starts.
  it('says the same whatever the settings and the date were when it was written', async () => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2032-06-15T12:00:00Z') })
    for (const name of ['NEXT_PUBLIC_SELF_HOSTED', 'COLLECTIONS_ENABLED', 'CUSTOMER_LOSS_ENABLED', 'COUNTERPARTY_SETOFF_ENABLED']) vi.stubEnv(name, 'true')
    for (const name of ['BOLAGET_COMPANY_IDS', 'BOLAGET_REGISTERS_COMPANY_IDS']) vi.stubEnv(name, '*')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://elsewhere.example')
    const { ALL_OPERATIONS: elsewhere, OPERATIONS: served } = await import('../registry')
    expect(elsewhere[0]).not.toBe(ALL_OPERATIONS[0])
    // Every switch is on here: nothing is held back, as it is above.
    expect(served).toHaveLength(elsewhere.length)
    expect(OPERATIONS.length).toBeLessThan(ALL_OPERATIONS.length)
    expect(elsewhere.map(operationIndexData)).toStrictEqual(ALL_OPERATIONS.map(operationIndexData))
  })

  it('refuses a row whose export is gone', async () => {
    const [group, file, , data] = rows[0]
    const index = builtOperationIndex([[group, file, 'gone', data]], { [file]: async () => ({}) })
    await expect(index.ALL_INDEXED_OPERATIONS[0].load()).rejects.toThrow(data.id)
  })
})
