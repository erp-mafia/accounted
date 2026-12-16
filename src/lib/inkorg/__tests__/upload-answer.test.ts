import { describe, expect, it } from 'vitest'
import { uploadAnswer, type UploadedFile } from '../upload-answer'
import type { UnderlagPlace } from '../underlag-place'

const inInbox = (id: string): UnderlagPlace => ({ kind: 'inbox', voucher: null, href: `/inkorg?fokus=${id}` })
const onVoucher: UnderlagPlace = { kind: 'voucher', voucher: 'A201', href: '/bookkeeping/je-1' }

const fresh = (name: string, id = name): UploadedFile => ({ name, place: inInbox(id) })
const had = (name: string, place: UnderlagPlace, receivedAt: string | null = '2026-11-12T10:00:00Z'): UploadedFile => ({
  name,
  place,
  alreadyHad: { receivedAt },
})

// 84% of uploads are booked and then leave every list; the toast says where the file is and opens it there.
describe('uploadAnswer: the one toast an upload answers with', () => {
  it('names one new file and opens it where it is', () => {
    expect(uploadAnswer([fresh('kvitto.pdf', 'item-1')])).toEqual({
      kind: 'uploaded',
      count: 1,
      name: 'kvitto.pdf',
      alreadyHad: 0,
      href: '/inkorg?fokus=item-1',
    })
  })

  it('counts several new files and opens the first', () => {
    expect(uploadAnswer([fresh('a.pdf', 'item-a'), fresh('b.pdf', 'item-b'), fresh('c.pdf', 'item-c')])).toMatchObject({
      kind: 'uploaded',
      count: 3,
      name: null,
      href: '/inkorg?fokus=item-a',
    })
  })

  it('says a file the company had came in before and where it is now, and opens it there', () => {
    expect(uploadAnswer([had('kvitto.pdf', onVoucher)])).toEqual({
      kind: 'already_had',
      count: 1,
      name: 'kvitto.pdf',
      receivedAt: '2026-11-12T10:00:00Z',
      place: onVoucher,
      href: '/bookkeeping/je-1',
    })
  })

  it('makes one toast of several files the company had, with the count, naming and opening the first', () => {
    const answer = uploadAnswer([had('a.pdf', onVoucher), had('b.pdf', inInbox('item-b'))])
    expect(answer).toMatchObject({ kind: 'already_had', count: 2, name: 'a.pdf', href: '/bookkeeping/je-1' })
  })

  it('leads with what came in when some files were new and some already there', () => {
    expect(uploadAnswer([had('a.pdf', onVoucher), fresh('b.pdf', 'item-b')])).toEqual({
      kind: 'uploaded',
      count: 1,
      name: 'b.pdf',
      alreadyHad: 1,
      href: '/inkorg?fokus=item-b',
    })
  })

  it('treats a file the upload filed straight onto a verifikat as one the company had', () => {
    expect(uploadAnswer([{ name: 'a.pdf', place: onVoucher }])).toMatchObject({ kind: 'already_had', receivedAt: null })
  })

  it('says nothing when no file went in', () => {
    expect(uploadAnswer([])).toBeNull()
  })
})
