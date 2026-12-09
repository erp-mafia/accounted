import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { buildSruZip } from '../filing-report-service'

describe('buildSruZip', () => {
  it('zips INFO.SRU and BLANKETTER.SRU', async () => {
    const zip = await JSZip.loadAsync(await buildSruZip({ infoSru: '#DATABESKRIVNING_START', blanketterSru: '#BLANKETT NE-2025P4' }))
    expect(Object.keys(zip.files).sort()).toEqual(['BLANKETTER.SRU', 'INFO.SRU'])
  })

  it('leaves INFO.SRU out when there is none (an NE without a fileable address)', async () => {
    const zip = await JSZip.loadAsync(await buildSruZip({ infoSru: null, blanketterSru: '#BLANKETT NE-2025P4' }))
    expect(Object.keys(zip.files)).toEqual(['BLANKETTER.SRU'])
  })
})
