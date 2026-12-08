/**
 * The two fakes the årsredovisning flow leans on, checked without a database:
 * the simulated BankID signs what the ceremony asked it to (the ceremony's own
 * binding checks accept it), and the in-memory Storage of a bare PostgREST
 * gives back what was archived.
 */
import { createClient } from '@supabase/supabase-js'
import { afterAll, describe, expect, it } from 'vitest'
import { signatureBindsPayload, signedVisibleText } from '@/lib/signing/visible-data'
import { setSimBankIdHolder, simBankId } from './bankid'
import { installSimNetwork } from './network'

describe('the simulated BankID', () => {
  it('starts nothing with nobody at the phone', async () => {
    const started = await simBankId.startBankIdSignature({ endUserIp: '127.0.0.1', userVisibleData: 'x', userNonVisibleData: '{}' })
    expect(started.ok).toBe(false)
  })

  it('signs what the start asked: the payload bound, the text carried', async () => {
    const payload = JSON.stringify({ request: 'r', signer: 's', sha256: 'a'.repeat(64) })
    setSimBankIdHolder({ givenName: 'Test', surname: 'Testsson', personalNumber: 'unused' })
    const started = await simBankId.startBankIdSignature({ endUserIp: '127.0.0.1', userVisibleData: 'Årsredovisning: *signera*', userNonVisibleData: payload })
    setSimBankIdHolder(null)
    if (!started.ok) throw new Error(started.code)

    const polled = await simBankId.pollBankIdSignature(started.data.sessionId)
    if (!polled.ok || polled.data.status !== 'complete') throw new Error(JSON.stringify(polled))
    const { signature } = polled.data
    expect(signatureBindsPayload(signature.signatureXml, payload)).toBe(true)
    expect(signatureBindsPayload(signature.signatureXml, '{"other":true}')).toBe(false)
    expect(signedVisibleText(signature.signatureXml)).toBe('Årsredovisning: *signera*')
    expect(signature).toMatchObject({ givenName: 'Test', surname: 'Testsson', name: 'Test Testsson' })
    // A session hands its signature out once, as TIC does.
    expect(await simBankId.pollBankIdSignature(started.data.sessionId)).toEqual({ ok: true, data: { status: 'gone' } })
  })

  it('lets only the named person sign an order locked to a personnummer', async () => {
    const lockedTo = async (personalNumber: string, atThePhone: string) => {
      setSimBankIdHolder({ givenName: 'Test', surname: 'Testsson', personalNumber: atThePhone })
      const started = await simBankId.startBankIdSignature({ endUserIp: '127.0.0.1', userVisibleData: 'x', userNonVisibleData: '{}', personalNumber })
      setSimBankIdHolder(null)
      if (!started.ok) throw new Error(started.code)
      const polled = await simBankId.pollBankIdSignature(started.data.sessionId)
      if (!polled.ok) throw new Error(polled.code)
      return polled.data.status
    }
    expect(await lockedTo('197001011234', '19700101-1234')).toBe('complete')
    expect(await lockedTo('197001011234', '198002022345')).toBe('failed')
  })
})

describe('the in-memory Storage of a bare PostgREST', () => {
  const realFetch = globalThis.fetch
  afterAll(() => {
    globalThis.fetch = realFetch
  })
  installSimNetwork({ databaseUrl: 'http://127.0.0.1:3000', bareRest: true })
  const storage = createClient('http://127.0.0.1:3000', 'sim', { auth: { persistSession: false } }).storage
  const path = 'documents/company/user/a.pdf'

  it('keeps an archived file to read back, and refuses to overwrite it', async () => {
    expect((await storage.getBucket('documents')).data).toMatchObject({ id: 'documents' })
    const bytes = Buffer.from('%PDF-1.7 simulated')
    expect((await storage.from('documents').upload(path, bytes, { contentType: 'application/pdf', upsert: false })).error).toBeNull()
    const read = await storage.from('documents').download(path)
    expect(read.data?.type).toBe('application/pdf')
    expect(Buffer.from(await read.data!.arrayBuffer()).toString()).toBe('%PDF-1.7 simulated')
    expect((await storage.from('documents').upload(path, bytes, { upsert: false })).error).not.toBeNull()
    expect((await storage.from('documents').download('documents/company/user/missing.pdf')).error).not.toBeNull()
  })

  it('answers a signed link in the shape Storage does', async () => {
    const { data } = await storage.from('documents').createSignedUrl(path, 3600)
    expect(data?.signedUrl).toMatch(/^http:\/\/127\.0\.0\.1:3000\/storage\/v1\/object\/sign\/documents\/documents\/company\/user\/a\.pdf\?token=/)
  })
})
