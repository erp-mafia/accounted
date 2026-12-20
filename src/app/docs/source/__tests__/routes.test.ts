import { describe, expect, it } from 'vitest'
import { GET as getIndex } from '../index.json/route'
import { GET as getLlmsFull } from '../llms-full.txt/route'
import { GET as getPage, generateStaticParams } from '../pages/[...path]/route'

const page = (path: string[]) => getPage(new Request('http://localhost/docs/source/pages'), { params: Promise.resolve({ path }) })

describe('/docs/source', () => {
  it('serves every page the index names, and prebuilds exactly those', async () => {
    const index = (await (await getIndex()).json()) as { pages: Array<{ path: string }> }
    const prebuilt = generateStaticParams().map((p) => p.path.join('/'))
    expect(prebuilt).toEqual(index.pages.map((p) => `${p.path}.md`))
    for (const file of prebuilt) {
      const res = await page(file.split('/'))
      expect(res.status, file).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    }
  })

  it('answers 404 for a page that does not exist or is held back', async () => {
    expect((await page(['nope.md'])).status).toBe(404)
    expect((await page(['errors'])).status).toBe(404)
    expect((await page(['reference', 'spend.md'])).status).toBe(404)
  })

  it('serves the whole docs as one file', async () => {
    const body = await (await getLlmsFull()).text()
    expect(body).toContain('# API reference')
    expect(body).toContain('# Changelog')
  })
})
