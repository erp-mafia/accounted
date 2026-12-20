import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebshopPaymentMethodPolicy } from '@/types'
import { savePaymentMethodMap, saveRememberedPaymentAccount, withChangedMethods } from '../payment-method-map'

const store = { platform: 'woocommerce', store_scope: 'butik.se/nya' } as const
const order = { ...store, payment_method: 'stripe' }
const NOT_BOOKED: WebshopPaymentMethodPolicy = { mode: 'not_booked' }

const answer = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body })
const storing = (map: unknown) => answer({ data: [{ payment_method_account_map: map }] })

const fetchMock = vi.fn()
/** The map the PUT, the second call, wrote. */
const written = () => JSON.parse(fetchMock.mock.calls[1][1].body as string).payment_method_account_map

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('savePaymentMethodMap', () => {
  it('reads the store, applies the change to what it holds now, and answers what was stored', async () => {
    const settings = { payment_method_account_map: { a: NOT_BOOKED } }
    fetchMock.mockResolvedValueOnce(storing({ a: NOT_BOOKED })).mockResolvedValueOnce(answer({ data: settings }))

    expect(await savePaymentMethodMap(store, (map) => ({ ...map, b: { mode: 'invoice' } }))).toEqual(settings)
    expect(fetchMock.mock.calls[0]).toEqual(['/api/webshop-orders/settings?platform=woocommerce&store_scope=butik.se%2Fnya'])
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      platform: 'woocommerce',
      store_scope: 'butik.se/nya',
      payment_method_account_map: { a: NOT_BOOKED, b: { mode: 'invoice' } },
    })
  })

  it('writes nothing when the store cannot be read, and throws when either call fails', async () => {
    fetchMock.mockResolvedValueOnce(answer({ error: {} }, false))
    await expect(savePaymentMethodMap(store, (map) => map)).rejects.toThrow('read failed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockResolvedValueOnce(answer({ data: [] })).mockResolvedValueOnce(answer({ error: {} }, false))
    await expect(savePaymentMethodMap(store, (map) => map)).rejects.toThrow('save failed')
  })
})

describe('withChangedMethods', () => {
  it('takes only what the form changed, so a choice saved elsewhere since stays', () => {
    const till = { till_card: { mode: 'book', account: '1580' } } as const
    const loaded = { swish: { mode: 'book', account: '1686' }, bacs: { mode: 'invoice' }, ...till } as const
    // Since the form opened, a colleague set the till's methods to Bokförs
    // inte här: one the form loaded with an account, and one it never saw.
    const stored = { ...loaded, till_card: NOT_BOOKED, till_cash: NOT_BOOKED }
    const draft = { swish: { mode: 'book', account: '1930' }, klarna: { mode: 'book', account: '1515' }, ...till } as const

    expect(withChangedMethods(stored, loaded, draft)).toEqual({
      // Changed, added and set back to Standard in the form.
      swish: { mode: 'book', account: '1930' },
      klarna: { mode: 'book', account: '1515' },
      // Not touched by it.
      till_card: NOT_BOOKED,
      till_cash: NOT_BOOKED,
    })
    expect(withChangedMethods(stored, loaded, loaded)).toEqual(stored)
  })
})

describe('saveRememberedPaymentAccount', () => {
  it('adds the account to the map the store has now and keeps the series', async () => {
    fetchMock
      .mockResolvedValueOnce(storing({ till_card: NOT_BOOKED, stripe: { mode: 'book', account: '1686', voucher_series: 'W' } }))
      .mockResolvedValueOnce(answer({ data: {} }))
    await saveRememberedPaymentAccount(order, '1684')
    expect(written()).toEqual({ till_card: NOT_BOOKED, stripe: { mode: 'book', account: '1684', voucher_series: 'W' } })
  })

  it('starts the map of a store without settings', async () => {
    fetchMock.mockResolvedValueOnce(answer({ data: [] })).mockResolvedValueOnce(answer({ data: {} }))
    await saveRememberedPaymentAccount(order, '1684')
    expect(written()).toEqual({ stripe: { mode: 'book', account: '1684' } })
  })

  it('saves nothing for a method that is Bokförs inte här by now, or for an order without one', async () => {
    fetchMock.mockResolvedValueOnce(storing({ stripe: NOT_BOOKED }))
    expect(await saveRememberedPaymentAccount(order, '1684')).toBeNull()
    expect(await saveRememberedPaymentAccount({ ...order, payment_method: null }, '1684')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('answers null when a call fails: the order is booked either way', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    expect(await saveRememberedPaymentAccount(order, '1684')).toBeNull()
  })
})
