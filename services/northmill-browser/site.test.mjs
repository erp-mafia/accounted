import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readDownload, sameDeviceLaunchUrl } from './site.mjs'
import { MAX_DOWNLOAD } from './policy.mjs'

test('same-device launch URL is rebuilt from the token alone', () => {
  const token = '0b8b1c3e-1111-4222-8333-944455556666'
  assert.equal(sameDeviceLaunchUrl(`bankid:///?autostarttoken=${token}&redirect=null`), `bankid:///?autostarttoken=${token}&redirect=null`)
  assert.equal(sameDeviceLaunchUrl(`bankid:///?autostarttoken=${token.toUpperCase()}&redirect=https://evil.test`), `bankid:///?autostarttoken=${token}&redirect=null`)
  assert.equal(sameDeviceLaunchUrl('bankid:///?autostarttoken=not-a-token'), null)
  assert.equal(sameDeviceLaunchUrl('https://www.northmill.com/'), null)
  assert.equal(sameDeviceLaunchUrl(`javascript:alert(1)//bankid:///?autostarttoken=${token}`), null)
})

test('a download leaves no file on disk, read or refused', async () => {
  const fake = (chunks) => {
    const download = { deleted: 0, createReadStream: async () => Readable.from(chunks), delete: async () => { download.deleted++ } }
    return download
  }
  const ok = fake([Buffer.from('a,b\n')])
  assert.equal((await readDownload(ok)).toString(), 'a,b\n')
  assert.equal(ok.deleted, 1)
  const huge = fake([Buffer.alloc(MAX_DOWNLOAD + 1)])
  await assert.rejects(readDownload(huge), /FILE_TOO_LARGE/)
  assert.equal(huge.deleted, 1)
  const missing = { deleted: 0, createReadStream: async () => null, delete: async () => { missing.deleted++ } }
  await assert.rejects(readDownload(missing), /DOWNLOAD_FAILED/)
  assert.equal(missing.deleted, 1)
})
