import { BokioClient } from '@/lib/providers/bokio/client'
import { WintClient } from '@/lib/providers/wint/client'
import { checkExecutionBudget, ExecutionBudgetExceeded, ResponseByteLimitExceeded, withExecutionDeadline } from '@/lib/http/execution-budget'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  providerSupportsSie,
  fetchProviderSieFiles,
  getAllowedFiscalYears,
  FiscalYearSelectionError,
  MAX_SELECTED_FISCAL_YEARS,
  PREVIEW_ANSWER_RESERVE_MS,
} from '../sie-fetcher'

// The allowed window is rolling (current year and the two before it): derive
// fixture years from the clock so these tests never go stale at new year.
const CY = new Date().getFullYear()

/**
 * Routes mocked fetch responses by URL substring. The fetcher goes through
 * the real provider clients (rate limiter in in-memory mode, retry on), so
 * these tests exercise the full request path including auth headers and the
 * encoding-detection decode of binary SIE payloads.
 */
function routeFetch(
  fetchSpy: ReturnType<typeof vi.spyOn>,
  routes: { match: string; respond: () => Response }[],
) {
  fetchSpy.mockImplementation(((input: RequestInfo | URL) => {
    const url = String(input)
    const route = routes.find((r) => url.includes(r.match))
    if (!route) {
      return Promise.resolve(new Response(`no mock for ${url}`, { status: 404 }))
    }
    return Promise.resolve(route.respond())
  }) as typeof fetch)
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Build a CP437-encoded SIE snippet containing "Företagskonto" (ö = 0x94). */
function cp437SieBytes(label: string): Uint8Array {
  const prefix = `#FLAGGA 0\n#KONTO 1930 "F`
  const suffix = `retagskonto ${label}"\n`
  const bytes: number[] = []
  for (const c of prefix) bytes.push(c.charCodeAt(0))
  bytes.push(0x94) // 'ö' in CP437
  for (const c of suffix) bytes.push(c.charCodeAt(0))
  return new Uint8Array(bytes)
}

function octetResponse(bytes: Uint8Array): Response {
  return new Response(bytes.buffer as ArrayBuffer, {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream' },
  })
}

describe('getAllowedFiscalYears (the default selection)', () => {
  it('is a rolling three-year window ending at the current year', () => {
    const years = getAllowedFiscalYears(new Date('2031-06-15'))
    expect([...years].sort((a, b) => a - b)).toEqual([2029, 2030, 2031])
  })

  it("rolls with the Swedish year, also on New Year's night", () => {
    const years = getAllowedFiscalYears(new Date('2026-12-31T23:30:00Z'))
    expect([...years].sort((a, b) => a - b)).toEqual([2025, 2026, 2027])
  })

  it('defaults to the real current year', () => {
    const years = getAllowedFiscalYears()
    expect(years.has(CY)).toBe(true)
    expect(years.has(CY - 2)).toBe(true)
    expect(years.has(CY - 3)).toBe(false)
  })
})

describe('MAX_SELECTED_FISCAL_YEARS', () => {
  it('bounds one request while allowing more than six years', () => {
    expect(MAX_SELECTED_FISCAL_YEARS).toBe(32)
  })
})

describe('providerSupportsSie', () => {
  it('is true for providers with SIE-over-API, false otherwise', () => {
    expect(providerSupportsSie('fortnox')).toBe(true)
    expect(providerSupportsSie('briox')).toBe(true)
    expect(providerSupportsSie('bjornlunden')).toBe(true)
    expect(providerSupportsSie('wint')).toBe(true)
    expect(providerSupportsSie('visma')).toBe(false)
    expect(providerSupportsSie('bokio')).toBe(true)
  })
})

describe('fetchProviderSieFiles', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch')
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  it('rejects providers without SIE support', async () => {
    await expect(fetchProviderSieFiles('visma', 't', undefined)).rejects.toThrow(
      /does not support SIE over API/,
    )
  })

  describe('bokio', () => {
    it('defaults to the newest three years and lists the rest for a later request', async () => {
      const years = Array.from({ length: 33 }, (_, i) => CY - 32 + i)
      routeFetch(fetchSpy, [{ match: '/fiscal-years', respond: () => jsonResponse({ items: years.map((year) => ({ id: `fy-${year}`, startDate: `${year}-01-01`, endDate: `${year}-12-31` })), currentPage: 1, totalPages: 1, totalItems: 33 }) }])
      const download = vi.spyOn(BokioClient.prototype, 'getBytes').mockResolvedValue({ bytes: new TextEncoder().encode('#FLAGGA 0\n').buffer, contentType: 'text/plain' })
      let result
      try { result = await fetchProviderSieFiles('bokio', 'token', 'company-1') } finally { download.mockRestore() }
      expect(result.files.map((file) => file.fiscalYear)).toEqual([CY - 2, CY - 1, CY])
      expect(result.omittedYears.map((row) => row.year)).toEqual(years.slice(0, 30))
      expect(result.sourceYears.filter((row) => row.inDefaultSelection).map((row) => row.year)).toEqual([CY - 2, CY - 1, CY])
    })
    it('rejects oversized explicit selections before contacting the provider',async()=>{
      await expect(fetchProviderSieFiles('bokio','token','company-1',{years:Array.from({length:33},(_,i)=>CY-i)})).rejects.toThrow(/years limit/)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
    it('refuses a batch when completed export bytes exceed the request limit',async()=>{
      routeFetch(fetchSpy,[{match:'/fiscal-years',respond:()=>jsonResponse({items:[2025,2026].map(year=>({id:`fy-${year}`,startDate:`${year}-01-01`,endDate:`${year}-12-31`})),currentPage:1,totalPages:1,totalItems:2})}])
      const content='#FLAGGA 0\n'
      const download=vi.spyOn(BokioClient.prototype,'getBytes').mockResolvedValue({bytes:new TextEncoder().encode(content).buffer,contentType:'text/plain'})
      const realLength=Buffer.byteLength
      const length=vi.spyOn(Buffer,'byteLength').mockImplementation((value,encoding)=>value===content ? 33*1024*1024 : realLength(value,encoding))
      try {await expect(fetchProviderSieFiles('bokio','token','company-1')).rejects.toThrow(/bytes limit/)}finally{length.mockRestore();download.mockRestore()}
    })
    it('stops at the byte limit for the preview and preselects only the years that fit',async()=>{
      const years=[CY-2,CY-1,CY]
      routeFetch(fetchSpy,[{match:'/fiscal-years',respond:()=>jsonResponse({items:years.map(year=>({id:`fy-${year}`,startDate:`${year}-01-01`,endDate:`${year}-12-31`})),currentPage:1,totalPages:1,totalItems:3})}])
      const content='#FLAGGA 0\n'
      const download=vi.spyOn(BokioClient.prototype,'getBytes').mockResolvedValue({bytes:new TextEncoder().encode(content).buffer,contentType:'text/plain'})
      const realLength=Buffer.byteLength
      const length=vi.spyOn(Buffer,'byteLength').mockImplementation((value,encoding)=>value===content ? 33*1024*1024 : realLength(value,encoding))
      let result
      let downloads=0
      try {result=await fetchProviderSieFiles('bokio','token','company-1',{stopAtByteLimit:true});downloads=download.mock.calls.length}finally{length.mockRestore();download.mockRestore()}
      expect(result.byteLimited).toBe(true)
      expect(result.files.map(file=>file.fiscalYear)).toEqual([CY-2])
      expect(result.sourceYears.map(row=>[row.year,row.inDefaultSelection])).toEqual([[CY-2,true],[CY-1,false],[CY,false]])
      // The year past the limit is the last one read: nothing after it is downloaded.
      expect(downloads).toBe(2)
    })
    it('preselects a start year only when every period starting in it fit the preview', async () => {
      // A short year and the next both start in CY-1: the selection names
      // CY-1 for both, so one fetched period alone does not make it fit.
      const periods=[[`${CY-2}-01-01`,`${CY-2}-12-31`],[`${CY-1}-01-01`,`${CY-1}-06-30`],[`${CY-1}-07-01`,`${CY}-06-30`]]
      routeFetch(fetchSpy,[{match:'/fiscal-years',respond:()=>jsonResponse({items:periods.map(([startDate,endDate])=>({id:`fy-${startDate}`,startDate,endDate})),currentPage:1,totalPages:1,totalItems:3})}])
      const small='#FLAGGA 0\n'
      const large='#FLAGGA 1\n'
      const download=vi.spyOn(BokioClient.prototype,'getBytes')
        .mockResolvedValueOnce({bytes:new TextEncoder().encode(small).buffer,contentType:'text/plain'})
        .mockResolvedValueOnce({bytes:new TextEncoder().encode(small).buffer,contentType:'text/plain'})
        .mockResolvedValue({bytes:new TextEncoder().encode(large).buffer,contentType:'text/plain'})
      const realLength=Buffer.byteLength
      const length=vi.spyOn(Buffer,'byteLength').mockImplementation((value,encoding)=>value===large ? 60*1024*1024 : realLength(value,encoding))
      let result
      try {result=await fetchProviderSieFiles('bokio','token','company-1',{stopAtByteLimit:true})}finally{length.mockRestore();download.mockRestore()}
      expect(result.byteLimited).toBe(true)
      expect(result.files.map(file=>file.fiscalYear)).toEqual([CY-2,CY-1])
      expect(result.sourceYears.map(row=>[row.fromDate,row.inDefaultSelection])).toEqual([[`${CY-2}-01-01`,true],[`${CY-1}-01-01`,false],[`${CY-1}-07-01`,false]])
    })
    it('leaves the per-file limit to the submit when the caller filters the export first', async () => {
      routeFetch(fetchSpy,[{match:'/fiscal-years',respond:()=>jsonResponse({items:[{id:'fy',startDate:`${CY}-01-01`,endDate:`${CY}-12-31`}],currentPage:1,totalPages:1,totalItems:1})}])
      const content='#FLAGGA 0\n'
      const download=vi.spyOn(BokioClient.prototype,'getBytes').mockResolvedValue({bytes:new TextEncoder().encode(content).buffer,contentType:'text/plain'})
      const realLength=Buffer.byteLength
      // Over the 50 MiB file limit, under the 64 MiB a request may carry.
      const length=vi.spyOn(Buffer,'byteLength').mockImplementation((value,encoding)=>value===content ? 55*1024*1024 : realLength(value,encoding))
      try {
        await expect(fetchProviderSieFiles('bokio','token','company-1',{years:[CY]})).rejects.toThrow(/bytes limit 52428800/)
        const result=await fetchProviderSieFiles('bokio','token','company-1',{years:[CY],fileLimitAtSubmit:true})
        expect(result.files.map(file=>file.fiscalYear)).toEqual([CY])
      }finally{length.mockRestore();download.mockRestore()}
    })
    it('stops at the preview deadline with the years read so far preselected', async () => {
      const years=[CY-2,CY-1,CY]
      routeFetch(fetchSpy,[{match:'/fiscal-years',respond:()=>jsonResponse({items:years.map(year=>({id:`fy-${year}`,startDate:`${year}-01-01`,endDate:`${year}-12-31`})),currentPage:1,totalPages:1,totalItems:3})}])
      const bytes={bytes:new TextEncoder().encode('#FLAGGA 0\n').buffer,contentType:'text/plain'}
      const download=vi.spyOn(BokioClient.prototype,'getBytes').mockResolvedValueOnce(bytes).mockRejectedValueOnce(new ExecutionBudgetExceeded('provider-sie-export')).mockResolvedValue(bytes)
      let result
      let downloads=0
      try {result=await fetchProviderSieFiles('bokio','token','company-1',{stopAtByteLimit:true});downloads=download.mock.calls.length}finally{download.mockRestore()}
      expect(result.timeLimited).toBe(true)
      expect(result.byteLimited).toBeUndefined()
      expect(result.files.map(file=>file.fiscalYear)).toEqual([CY-2])
      expect(result.sourceYears.map(row=>[row.year,row.inDefaultSelection])).toEqual([[CY-2,true],[CY-1,false],[CY,false]])
      expect(downloads).toBe(2)
    })
    it('counts the preview\'s export deadline from the request\'s deadline, not from the fetch start', async () => {
      const years = [CY - 1, CY]
      routeFetch(fetchSpy, [{ match: '/fiscal-years', respond: () => jsonResponse({ items: years.map((year) => ({ id: `fy-${year}`, startDate: `${year}-01-01`, endDate: `${year}-12-31` })), currentPage: 1, totalPages: 1, totalItems: 2 }) }])
      const bytes = { bytes: new TextEncoder().encode('#FLAGGA 0\n').buffer, contentType: 'text/plain' }
      // A slow export that notices its own deadline, as the clients' fetches do.
      const download = vi.spyOn(BokioClient.prototype, 'getBytes').mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150))
        checkExecutionBudget()
        return bytes
      })
      let result
      try {
        // The request has the answer reserve plus 50 ms left: the exports get 50 ms, not 240 s.
        result = await withExecutionDeadline(Date.now() + PREVIEW_ANSWER_RESERVE_MS + 50, 'route', () =>
          fetchProviderSieFiles('bokio', 'token', 'company-1', { stopAtByteLimit: true }))
      } finally { download.mockRestore() }
      expect(result.timeLimited).toBe(true)
      expect(result.files).toEqual([])
    })
    it('still ends /sie-data and a spent request on the deadline', async () => {
      const years=[CY-1,CY]
      routeFetch(fetchSpy,[{match:'/fiscal-years',respond:()=>jsonResponse({items:years.map(year=>({id:`fy-${year}`,startDate:`${year}-01-01`,endDate:`${year}-12-31`})),currentPage:1,totalPages:1,totalItems:2})}])
      const download=vi.spyOn(BokioClient.prototype,'getBytes').mockRejectedValue(new ExecutionBudgetExceeded('provider-sie-export'))
      try {
        await expect(fetchProviderSieFiles('bokio','token','company-1')).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
        // The request's own budget runs out during the export: the preview cannot answer, so it does not stop softly.
        // The clock is moved past the request deadline inside the download, so the export
        // starts with time left and its failure meets a spent request (no real timing).
        const realNow=Date.now.bind(Date);let skew=0
        const now=vi.spyOn(Date,'now').mockImplementation(()=>realNow()+skew)
        let downloaded=false
        try {
          await expect(withExecutionDeadline(Date.now()+120_000,'preview',async()=>{
            download.mockImplementation(async()=>{downloaded=true;skew=60_000;throw new ExecutionBudgetExceeded('provider-sie-export')})
            return withExecutionDeadline(Date.now()+PREVIEW_ANSWER_RESERVE_MS+10_000,'route',()=>fetchProviderSieFiles('bokio','token','company-1',{stopAtByteLimit:true}))
          })).rejects.toBeInstanceOf(ExecutionBudgetExceeded)
          expect(downloaded).toBe(true)
        } finally {now.mockRestore()}
      } finally {download.mockRestore()}
    })
    it('reads held years last in a run that fits, so the limit falls on them', async () => {
      const years=[CY-2,CY-1,CY]
      routeFetch(fetchSpy,[{match:'/fiscal-years',respond:()=>jsonResponse({items:years.map(year=>({id:`fy-${year}`,startDate:`${year}-01-01`,endDate:`${year}-12-31`})),currentPage:1,totalPages:1,totalItems:3})}])
      const order:(number|undefined)[]=[]
      const download=vi.spyOn(BokioClient.prototype,'getBytes').mockImplementation(async(...args)=>{order.push(years.find(year=>args.map(String).join(' ').includes(`fy-${year}/`)));return {bytes:new TextEncoder().encode('#FLAGGA 0\n').buffer,contentType:'text/plain'}})
      let result
      try {result=await fetchProviderSieFiles('bokio','token','company-1',{stopAtByteLimit:true,skipYears:[CY-2]})}finally{download.mockRestore()}
      expect(order).toEqual([CY-1,CY,CY-2])
      expect(result.files.map(file=>file.fiscalYear)).toEqual(years)
    })
    it('fetches the newest three of nine source years by default and preserves an explicit subset', async () => {
      const years = Array.from({ length: 9 }, (_, i) => CY - 8 + i)
      routeFetch(fetchSpy, [
        { match: '/fiscal-years', respond: () => jsonResponse({ items: years.map((year) => ({ id: `fy-${year}`, startDate: `${year}-01-01`, endDate: `${year}-12-31` })), currentPage: 1, totalPages: 1, totalItems: 9 }) },
        { match: '/sie/', respond: () => new Response('#FLAGGA 0\n#KONTO 1930 "Bank"\n', { status: 200 }) },
      ])
      const all = await fetchProviderSieFiles('bokio', 'token', 'company-1')
      expect(all.availableYears).toEqual([CY - 2, CY - 1, CY])
      expect(all.files).toHaveLength(3)
      expect(all.omittedYears.map((row) => row.year)).toEqual(years.slice(0, 6))
      const subset = await fetchProviderSieFiles('bokio', 'token', 'company-1', { years: [CY, CY - 8] })
      expect(subset.files.map((file) => file.fiscalYear)).toEqual([CY - 8, CY])
      expect(subset.omittedYears).toHaveLength(7)
    })

    function yearsResponse(page: number) {
      return jsonResponse({
        items: [{ id: `fy-${page}`, startDate: `${CY - 2 + page}-07-01`, endDate: `${CY - 1 + page}-06-30` }],
        currentPage: page, totalPages: 2, totalItems: 2,
      })
    }

    it('pages fiscal years and downloads company-scoped exports with decoded Swedish text', async () => {
      routeFetch(fetchSpy, [
        { match: '/companies/company-1/fiscal-years?page=1', respond: () => yearsResponse(1) },
        { match: '/companies/company-1/fiscal-years?page=2', respond: () => yearsResponse(2) },
        { match: '/companies/company-1/sie/fy-1/download', respond: () => octetResponse(cp437SieBytes('Bokio')) },
        { match: '/companies/company-1/sie/fy-2/download', respond: () => new Response('#KONTO 1930 "Företagskonto"') },
      ])
      const result = await fetchProviderSieFiles('bokio', 'token', 'company-1')
      expect(result.files.map((f) => f.fiscalYear)).toEqual([CY - 1, CY])
      expect(result.files.every((f) => f.rawContent.includes('Företagskonto'))).toBe(true)
      expect(result.sourceYears[0]).toMatchObject({ fromDate: `${CY - 1}-07-01`, toDate: `${CY}-06-30` })
      expect(result.failedYears).toEqual([])
      expect(fetchSpy).toHaveBeenCalledTimes(4)
      for (const [, init] of fetchSpy.mock.calls) {
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer token')
      }
    })

    it('fetches only the latest selected year for preview', async () => {
      routeFetch(fetchSpy, [
        { match: '/fiscal-years?page=1', respond: () => yearsResponse(1) },
        { match: '/fiscal-years?page=2', respond: () => yearsResponse(2) },
        { match: '/sie/fy-2/download', respond: () => new Response('#FLAGGA 0') },
      ])
      const result = await fetchProviderSieFiles('bokio', 'token', 'company-1', { latestOnly: true })
      expect(result.files.map((f) => f.fiscalYear)).toEqual([CY])
      expect(fetchSpy).toHaveBeenCalledTimes(3)
    })

    it.each([401, 404])('reports an HTTP %s export as a failed year', async (status) => {
      routeFetch(fetchSpy, [
        { match: '/fiscal-years', respond: () => jsonResponse({ items: [{ id: 'fy', startDate: `${CY}-01-01`, endDate: `${CY}-12-31` }], totalPages: 1, currentPage: 1, totalItems: 1 }) },
        { match: '/sie/fy/download', respond: () => new Response('Refused', { status }) },
      ])
      const result = await fetchProviderSieFiles('bokio', 'token', 'company-1')
      expect(result.files).toEqual([])
      expect(result.failedYears).toEqual([expect.objectContaining({ year: CY, error: expect.stringContaining(String(status)) })])
    })

    it('propagates all-denied exports instead of returning an empty preview', async () => {
      routeFetch(fetchSpy, [
        { match: '/fiscal-years?page=1', respond: () => yearsResponse(1) },
        { match: '/fiscal-years?page=2', respond: () => yearsResponse(2) },
        { match: '/sie/', respond: () => new Response('Forbidden', { status: 403 }) },
      ])
      await expect(fetchProviderSieFiles('bokio', 'token', 'company-1')).rejects.toMatchObject({ statusCode: 403, grantProven: true, name: 'BokioSieExportsDeniedError' })
    })

    it('keeps successful years when another export is denied', async () => {
      routeFetch(fetchSpy, [
        { match: '/fiscal-years?page=1', respond: () => yearsResponse(1) },
        { match: '/fiscal-years?page=2', respond: () => yearsResponse(2) },
        { match: '/sie/fy-1/', respond: () => new Response('Forbidden', { status: 403 }) },
        { match: '/sie/fy-2/', respond: () => new Response('#FLAGGA 0') },
      ])
      const result = await fetchProviderSieFiles('bokio', 'token', 'company-1')
      expect(result.files.map((f) => f.fiscalYear)).toEqual([CY])
      expect(result.failedYears).toEqual([expect.objectContaining({ year: CY - 1, error: expect.stringContaining('403') })])
    })

    it('labels January fiscal years consistently west of UTC', async () => {
      const previousTZ = process.env.TZ
      process.env.TZ = 'America/Los_Angeles'
      try {
        routeFetch(fetchSpy, [
          { match: '/fiscal-years', respond: () => jsonResponse({ items: [{ id: 'fy', startDate: `${CY}-01-01`, endDate: `${CY}-12-31` }], currentPage: 1, totalPages: 1, totalItems: 1 }) },
          { match: '/sie/fy/', respond: () => new Response('#FLAGGA 0') },
        ])
        const result = await fetchProviderSieFiles('bokio', 'token', 'company-1', { years: [CY] })
        expect(result.availableYears).toEqual([CY])
        expect(result.files[0].fiscalYear).toBe(CY)
      } finally {
        if (previousTZ === undefined) delete process.env.TZ
        else process.env.TZ = previousTZ
      }
    })

    it('rejects a missing company id before making requests', async () => {
      await expect(fetchProviderSieFiles('bokio', 'token', undefined)).rejects.toThrow('company id')
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  describe('briox', () => {
    const yearRoutes = {
      match: '/financialyear',
      respond: () =>
        jsonResponse({
          data: {
            financialyears: [
              { id: '8', fromdate: `${CY - 3}-01-01`, todate: `${CY - 3}-12-31` },
              { id: '9', fromdate: `${CY - 2}-01-01`, todate: `${CY - 2}-12-31` },
              { id: '10', fromdate: `${CY - 1}-01-01`, todate: `${CY - 1}-12-31` },
            ],
          },
        }),
    }

    it('fetches one decoded SIE file per allowed fiscal year', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        { match: '/sie/9/4', respond: () => octetResponse(cp437SieBytes(String(CY - 2))) },
        { match: '/sie/10/4', respond: () => octetResponse(cp437SieBytes(String(CY - 1))) },
      ])

      const result = await fetchProviderSieFiles('briox', 'token', undefined)

      // CY-3 is outside the allowed window and must not be fetched
      expect(getAllowedFiscalYears().has(CY - 3)).toBe(false)
      expect(result.files.map((f) => f.fiscalYear)).toEqual([CY - 2, CY - 1])
      expect(result.failedYears).toEqual([])
      // Every source year is NAMED with the provider's own bounds and its
      // default-selection flag (the picker), and the one outside the
      // selection is reported as omitted (#2211): nothing is left out silently.
      expect(result.sourceYears).toEqual([
        { year: CY - 3, fromDate: `${CY - 3}-01-01`, toDate: `${CY - 3}-12-31`, inDefaultSelection: false },
        { year: CY - 2, fromDate: `${CY - 2}-01-01`, toDate: `${CY - 2}-12-31`, inDefaultSelection: true },
        { year: CY - 1, fromDate: `${CY - 1}-01-01`, toDate: `${CY - 1}-12-31`, inDefaultSelection: true },
      ])
      expect(result.omittedYears).toEqual([
        { year: CY - 3, fromDate: `${CY - 3}-01-01`, toDate: `${CY - 3}-12-31`, inDefaultSelection: false },
      ])
      // CP437 bytes decoded into proper Swedish characters
      expect(result.files[0].rawContent).toContain(`Företagskonto ${CY - 2}`)
      expect(result.files[1].rawContent).toContain(`Företagskonto ${CY - 1}`)
      expect(fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]))).not.toContainEqual(
        expect.stringContaining('/sie/8/4'),
      )
    })

    it('latestOnly fetches just the most recent year but reports all years', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        { match: '/sie/10/4', respond: () => octetResponse(cp437SieBytes(String(CY - 1))) },
      ])

      const result = await fetchProviderSieFiles('briox', 'token', undefined, { latestOnly: true })

      expect(result.files).toHaveLength(1)
      expect(result.files[0].fiscalYear).toBe(CY - 1)
      // Every source year is still named for the picker; only the newest is fetched.
      expect(result.sourceYears.map((fy) => fy.year)).toEqual([CY - 3, CY - 2, CY - 1])
      const sieCalls = fetchSpy.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/sie/'))
      expect(sieCalls).toHaveLength(1)
    })

    it('reports a year whose export fails in failedYears and keeps the rest', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        // 404 is non-retryable, so the bad year fails fast
        { match: '/sie/9/4', respond: () => new Response('gone', { status: 404 }) },
        { match: '/sie/10/4', respond: () => octetResponse(cp437SieBytes(String(CY - 1))) },
      ])

      const result = await fetchProviderSieFiles('briox', 'token', undefined)

      expect(result.files.map((f) => f.fiscalYear)).toEqual([CY - 1])
      // The failed year must NOT be dropped silently: importing only the
      // surviving years would break IB/UB continuity unnoticed.
      expect(result.failedYears).toEqual([
        { year: CY - 2, error: expect.stringContaining('404'), code: 'PROVIDER_SIE_FETCH_FAILED' },
      ])
    })

    it('classifies a refused export as a closed ledger, since the year list already answered on the token (crm#1118)', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        // 403 is non-retryable. Briox says nothing more than the status, so
        // only the year list that came back first tells this from a dead token.
        { match: '/sie/', respond: () => new Response('forbidden', { status: 403 }) },
      ])

      const result = await fetchProviderSieFiles('briox', 'token', undefined)

      expect(result.files).toEqual([])
      expect(result.failedYears).toEqual([
        { year: CY - 2, error: expect.stringContaining('403'), code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'permission' },
        { year: CY - 1, error: expect.stringContaining('403'), code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'permission' },
      ])
    })
  })

  describe('fortnox', () => {
    const yearRoutes = {
      match: '/financialyears',
      respond: () =>
        jsonResponse({
          FinancialYears: [
            // A broken first year (issue #2211): starts before the window,
            // so it is left out. Listed first as Fortnox does.
            { Id: 4, FromDate: `${CY - 4}-09-01`, ToDate: `${CY - 3}-12-31` },
            { Id: 5, FromDate: `${CY - 2}-01-01`, ToDate: `${CY - 2}-12-31` },
            { Id: 6, FromDate: `${CY - 1}-01-01`, ToDate: `${CY - 1}-12-31` },
          ],
        }),
    }

    it('fetches SIE via /sie/4?financialyear={id} and decodes UTF-8 bodies', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        {
          match: '/sie/4?financialyear=',
          respond: () => new Response('#FLAGGA 0\n#KONTO 1930 "Företagskonto"\n', { status: 200 }),
        },
      ])

      const result = await fetchProviderSieFiles('fortnox', 'token', undefined)

      expect(result.files.map((f) => f.fiscalYear)).toEqual([CY - 2, CY - 1])
      expect(result.files).toHaveLength(2)
      expect(result.failedYears).toEqual([])
      expect(result.files[0].rawContent).toContain('#KONTO 1930 "Företagskonto"')
      const sieUrls = fetchSpy.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .filter((u: string) => u.includes('/sie/4'))
      expect(sieUrls).toHaveLength(2)
      expect(sieUrls[0]).toContain('financialyear=5')
      expect(sieUrls[1]).toContain('financialyear=6')
    })

    it('names the broken first year outside the default selection, with the bounds Fortnox reports (#2211)', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        {
          match: '/sie/4?financialyear=',
          respond: () => new Response('#FLAGGA 0\n#KONTO 1930 "Företagskonto"\n', { status: 200 }),
        },
      ])

      const result = await fetchProviderSieFiles('fortnox', 'token', undefined)

      // Derived from the /financialyears list already fetched: no extra call,
      // and no SIE export for the year outside the selection.
      const broken = { year: CY - 4, fromDate: `${CY - 4}-09-01`, toDate: `${CY - 3}-12-31`, inDefaultSelection: false }
      expect(result.sourceYears[0]).toEqual(broken)
      expect(result.sourceYears.map((fy) => fy.inDefaultSelection)).toEqual([false, true, true])
      expect(result.omittedYears).toEqual([broken])
      const fyListCalls = fetchSpy.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/financialyears'))
      expect(fyListCalls).toHaveLength(1)
      expect(fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]))).not.toContainEqual(
        expect.stringContaining('financialyear=4'),
      )
    })

    it('refuses a selected year the source does not have, before any SIE export', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        {
          match: '/sie/4?financialyear=',
          respond: () => new Response('#FLAGGA 0\n#KONTO 1930 "Företagskonto"\n', { status: 200 }),
        },
      ])

      const attempt = fetchProviderSieFiles('fortnox', 'token', undefined, { years: [CY - 1, CY - 9] })

      await expect(attempt).rejects.toBeInstanceOf(FiscalYearSelectionError)
      await expect(attempt).rejects.toMatchObject({ unknownYears: [CY - 9] })
      // Only the year listing was called: the unknown year cost no export,
      // and neither did the known one.
      const urls = fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]))
      expect(urls.filter((u: string) => u.includes('/financialyears'))).toHaveLength(1)
      expect(urls.filter((u: string) => u.includes('/sie/4'))).toHaveLength(0)
    })

    it('fetches exactly the years the picker selected, oldest first (#2238)', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        {
          match: '/sie/4?financialyear=',
          respond: () => new Response('#FLAGGA 0\n#KONTO 1930 "Företagskonto"\n', { status: 200 }),
        },
      ])

      // The broken first year ticked, the middle default year unticked.
      const result = await fetchProviderSieFiles('fortnox', 'token', undefined, {
        years: [CY - 1, CY - 4],
      })

      expect(result.files.map((f) => f.fiscalYear)).toEqual([CY - 4, CY - 1])
      const sieUrls = fetchSpy.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .filter((u: string) => u.includes('/sie/4'))
      expect(sieUrls).toHaveLength(2)
      expect(sieUrls[0]).toContain('financialyear=4')
      expect(sieUrls[1]).toContain('financialyear=6')
      // The unticked default year is the omitted one now; the flag still
      // says what the default would have been.
      expect(result.omittedYears).toEqual([
        { year: CY - 2, fromDate: `${CY - 2}-01-01`, toDate: `${CY - 2}-12-31`, inDefaultSelection: true },
      ])
    })

    it('decodes CP437 bytes from the Fortnox SIE endpoint (no blind UTF-8 text())', async () => {
      // Some Fortnox endpoint variants serve the SIE body in CP437 (the SIE
      // spec encoding). A blind response.text() would turn å/ä/ö into U+FFFD
      // irrecoverably: the byte-level path must detect-decode like Briox/BL.
      routeFetch(fetchSpy, [
        yearRoutes,
        {
          match: '/sie/4?financialyear=',
          respond: () => octetResponse(cp437SieBytes(String(CY - 1))),
        },
      ])

      const result = await fetchProviderSieFiles('fortnox', 'token', undefined)

      expect(result.files).toHaveLength(2)
      expect(result.files[1].rawContent).toContain(`Företagskonto ${CY - 1}`)
      expect(result.files[1].rawContent).not.toContain('�')
    })

    it('classifies an export Fortnox refuses for a missing licence, with the reason that names the remedy (crm#1118)', async () => {
      routeFetch(fetchSpy, [
        yearRoutes,
        {
          match: '/sie/4?financialyear=',
          respond: () =>
            new Response(
              JSON.stringify({
                ErrorInformation: { error: 1, message: 'Det finns ingen aktiv licens för önskat scope.', code: 2001101 },
              }),
              { status: 400 },
            ),
        },
      ])

      const result = await fetchProviderSieFiles('fortnox', 'token', undefined)

      expect(result.files).toEqual([])
      expect(result.failedYears.map(({ year, code, reason }) => ({ year, code, reason }))).toEqual([
        { year: CY - 2, code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'license' },
        { year: CY - 1, code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'license' },
      ])
    })
  })

  describe('bjornlunden', () => {
    it('requires the company User-Key (providerCompanyId)', async () => {
      await expect(fetchProviderSieFiles('bjornlunden', 't', undefined)).rejects.toThrow(/User-Key/)
    })

    it('fetches date-ranged exports with the User-Key header', async () => {
      routeFetch(fetchSpy, [
        {
          match: `/sie/export/${CY - 1}-01-01/${CY - 1}-12-31`,
          respond: () => octetResponse(cp437SieBytes(String(CY - 1))),
        },
        {
          match: '/financialyear',
          respond: () =>
            jsonResponse([
              {
                entityId: 0,
                id: `${CY - 5}01`,
                fromDate: `${CY - 5}-01-01`,
                toDate: `${CY - 5}-12-31`,
                open: false,
              },
              {
                entityId: 1,
                id: `${CY - 1}01`,
                fromDate: `${CY - 1}-01-01`,
                toDate: `${CY - 1}-12-31`,
                open: true,
              },
            ]),
        },
      ])

      const result = await fetchProviderSieFiles('bjornlunden', 'token', 'user-key-guid')

      expect(result.files).toHaveLength(1)
      expect(result.files[0].fiscalYear).toBe(CY - 1)
      expect(result.files[0].rawContent).toContain(`Företagskonto ${CY - 1}`)
      expect(result.omittedYears).toEqual([
        { year: CY - 5, fromDate: `${CY - 5}-01-01`, toDate: `${CY - 5}-12-31`, inDefaultSelection: false },
      ])
      expect(fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]))).not.toContainEqual(
        expect.stringContaining(`/sie/export/${CY - 5}`),
      )

      const exportCall = fetchSpy.mock.calls.find((c: unknown[]) => String(c[0]).includes('/sie/export/'))
      expect(exportCall).toBeDefined()
      expect((exportCall![1] as RequestInit).headers).toMatchObject({
        'User-Key': 'user-key-guid',
        Authorization: 'Bearer token',
      })
    })

    it('also decodes the swagger-declared base64 body shape', async () => {
      // BL's swagger declares the export as a base64 string; the live API
      // sends raw bytes. Guard the contingency path: a JSON-quoted base64
      // payload of CP437 SIE bytes must decode to the same content.
      const sieBytes = cp437SieBytes(String(CY - 1))
      const base64 = Buffer.from(sieBytes).toString('base64')
      routeFetch(fetchSpy, [
        {
          match: `/sie/export/${CY - 1}-01-01/${CY - 1}-12-31`,
          respond: () =>
            new Response(JSON.stringify(base64), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        },
        {
          match: '/financialyear',
          respond: () =>
            jsonResponse([
              {
                entityId: 1,
                id: `${CY - 1}01`,
                fromDate: `${CY - 1}-01-01`,
                toDate: `${CY - 1}-12-31`,
                open: true,
              },
            ]),
        },
      ])

      const result = await fetchProviderSieFiles('bjornlunden', 'token', 'user-key-guid')

      expect(result.files).toHaveLength(1)
      expect(result.files[0].rawContent).toContain(`Företagskonto ${CY - 1}`)
    })
  })
})

describe('fetchProviderSieFiles: wint (SIE rendered from voucher data)', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch')
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  function wintList(items: unknown[]): Response {
    return jsonResponse({ Items: items, Page: 1, NumPerPage: 200, TotalItems: items.length })
  }

  function routeWint() {
    routeFetch(fetchSpy, [
      {
        match: '/api/Auth',
        respond: () =>
          jsonResponse({
            Id: 123,
            Name: 'Bolaget AB',
            Org: '556699-0011',
            FinancialYears: [
              // Before the window: named in omittedYears, never fetched.
              { Id: 0, Start: `${CY - 3}-01-01T00:00:00`, End: `${CY - 3}-12-31T00:00:00` },
              { Id: 1, Start: `${CY - 1}-01-01T00:00:00`, End: `${CY - 1}-12-31T00:00:00` },
              { Id: 2, Start: `${CY}-01-01T00:00:00`, End: `${CY}-12-31T00:00:00` },
            ],
          }),
      },
      {
        match: '/api/Account',
        respond: () =>
          wintList([
            // Ib anchors to the CURRENT year: 1930 opened this year at 1000
            // (built by last year's +1000 movement from 0).
            { Id: 'a1', Name: 'Företagskonto', Number: 1930, SRU: 7281, Ib: 1000 },
            { Id: 'a2', Name: 'Försäljning', Number: 3010, SRU: 7410, Ib: 0 },
          ]),
      },
      {
        match: `BookingDateStart=${CY - 1}-01-01`,
        respond: () =>
          wintList([
            {
              SeriesShortName: 'A',
              Number: 1,
              BookingDate: `${CY - 1}-05-01T00:00:00`,
              Text: 'Försäljning',
              Deleted: false,
              Transactions: [
                { AccountNumber: 1930, Amount: 1000 },
                { AccountNumber: 3010, Amount: -1000 },
              ],
            },
          ]),
      },
      {
        match: `BookingDateStart=${CY}-01-01`,
        respond: () =>
          wintList([
            {
              SeriesShortName: 'A',
              Number: 1,
              BookingDate: `${CY}-02-01T00:00:00`,
              Text: 'Försäljning i år',
              Deleted: false,
              Transactions: [
                { AccountNumber: 1930, Amount: 500 },
                { AccountNumber: 3010, Amount: -500 },
              ],
            },
          ]),
      },
    ])
  }

  it('renders one parseable SIE file per year with derived opening balances', async () => {
    routeWint()

    const result = await fetchProviderSieFiles('wint', 'jwt-token', undefined)

    expect(result.failedYears).toEqual([])
    expect(result.files.map((f) => f.fiscalYear)).toEqual([CY - 1, CY])
    expect(result.omittedYears).toEqual([
      { year: CY - 3, fromDate: `${CY - 3}-01-01`, toDate: `${CY - 3}-12-31`, inDefaultSelection: false },
    ])
    expect(fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]))).not.toContainEqual(
      expect.stringContaining(`BookingDateStart=${CY - 3}`),
    )

    const prev = result.files[0].rawContent
    const curr = result.files[1].rawContent
    // Previous year: derived backward from the anchor (1000 - 1000 = 0), and
    // the zero IB is still printed because the account has a nonzero UB
    expect(prev).toContain('#IB 0 1930 0.00')
    expect(prev).toContain('#UB 0 1930 1000.00')
    expect(prev).toContain('#VER "A" 1')
    // Current year: anchor IB straight from /api/Account
    expect(curr).toContain('#IB 0 1930 1000.00')
    expect(curr).toContain('#UB 0 1930 1500.00')
    expect(curr).toContain('#FNAMN "Bolaget AB"')
    expect(curr).toContain('#ORGNR 556699-0011')
  })

  it('latestOnly renders just the newest year but still lists every source year', async () => {
    routeWint()

    const result = await fetchProviderSieFiles('wint', 'jwt-token', undefined, { latestOnly: true })

    expect(result.sourceYears.map((fy) => fy.year)).toEqual([CY - 3, CY - 1, CY])
    expect(result.files.map((f) => f.fiscalYear)).toEqual([CY])
  })

  it('fails a year loudly when its voucher fetch errors, and still renders the anchor year', async () => {
    routeFetch(fetchSpy, [
      {
        match: '/api/Auth',
        respond: () =>
          jsonResponse({
            Id: 123,
            Name: 'Bolaget AB',
            Org: '556699-0011',
            FinancialYears: [
              { Id: 1, Start: `${CY - 1}-01-01T00:00:00`, End: `${CY - 1}-12-31T00:00:00` },
              { Id: 2, Start: `${CY}-01-01T00:00:00`, End: `${CY}-12-31T00:00:00` },
            ],
          }),
      },
      {
        match: '/api/Account',
        respond: () => wintList([{ Id: 'a1', Name: 'Företagskonto', Number: 1930, SRU: 7281, Ib: 1000 }]),
      },
      {
        // 404 is non-retryable: the older year fails fast
        match: `BookingDateStart=${CY - 1}-01-01`,
        respond: () => new Response('gone', { status: 404 }),
      },
      {
        match: `BookingDateStart=${CY}-01-01`,
        respond: () =>
          wintList([
            {
              SeriesShortName: 'A',
              Number: 1,
              BookingDate: `${CY}-02-01T00:00:00`,
              Text: 'Försäljning i år',
              Deleted: false,
              Transactions: [
                { AccountNumber: 1930, Amount: 500 },
                { AccountNumber: 3010, Amount: -500 },
              ],
            },
          ]),
      },
    ])

    const result = await fetchProviderSieFiles('wint', 'jwt-token', undefined)

    // The anchor year derives from its own Ib and still renders; the failed
    // year is REPORTED, never silently dropped (IB/UB continuity would break
    // unnoticed otherwise).
    expect(result.files.map((f) => f.fiscalYear)).toEqual([CY])
    expect(result.files[0].rawContent).toContain('#IB 0 1930 1000.00')
    expect(result.failedYears).toEqual([
      { year: CY - 1, error: expect.stringContaining('404'), code: 'PROVIDER_SIE_FETCH_FAILED' },
    ])
  })
  it('ends the fetch on a request-level limit instead of recording it as one failed year', async () => {
    routeFetch(fetchSpy, [
      {
        match: '/api/Auth',
        respond: () => jsonResponse({
          Id: 123, Name: 'Bolaget AB', Org: '556699-0011',
          FinancialYears: [{ Id: 2, Start: `${CY}-01-01T00:00:00`, End: `${CY}-12-31T00:00:00` }],
        }),
      },
    ])
    const realPaginated = WintClient.prototype.getPaginated
    const paginated = vi.spyOn(WintClient.prototype, 'getPaginated').mockImplementation(function (this: WintClient, ...args: [string, string]) {
      if (String(args[1]).startsWith('/api/Voucher')) return Promise.reject(new ResponseByteLimitExceeded(1))
      if (String(args[1]).startsWith('/api/Account')) return Promise.resolve([])
      return realPaginated.apply(this, args as never)
    } as never)
    try {
      await expect(fetchProviderSieFiles('wint', 'jwt-token', undefined)).rejects.toBeInstanceOf(ResponseByteLimitExceeded)
    } finally {
      paginated.mockRestore()
    }
  })

  it('loads vouchers only for the default window the preview chose, not every source year', async () => {
    const years = Array.from({ length: 34 }, (_, i) => CY - 33 + i)
    routeFetch(fetchSpy, [
      {
        match: '/api/Auth',
        respond: () => jsonResponse({
          Id: 123, Name: 'Bolaget AB', Org: '556699-0011',
          FinancialYears: years.map((year, i) => ({ Id: i + 1, Start: `${year}-01-01T00:00:00`, End: `${year}-12-31T00:00:00` })),
        }),
      },
    ])
    const voucherYears: number[] = []
    const realPaginated = WintClient.prototype.getPaginated
    const paginated = vi.spyOn(WintClient.prototype, 'getPaginated').mockImplementation(function (this: WintClient, ...args: [string, string]) {
      const path = String(args[1])
      if (path.startsWith('/api/Voucher')) {
        voucherYears.push(Number(/BookingDateStart=(\d{4})/.exec(path)?.[1]))
        return Promise.resolve([])
      }
      if (path.startsWith('/api/Account')) return Promise.resolve([])
      return realPaginated.apply(this, args as never)
    } as never)
    try {
      await fetchProviderSieFiles('wint', 'jwt-token', undefined, { stopAtByteLimit: true })
    } finally {
      paginated.mockRestore()
    }
    // The newest three: the older years are outside the window and outside the chain to the current-year anchor.
    expect(voucherYears.sort((a, b) => a - b)).toEqual([CY - 2, CY - 1, CY])
  })

  it('counts the voucher JSON against its own quota, not the request\'s SIE quota', async () => {
    // Every response under the request's quota alone, the voucher JSON over
    // it: the rendered SIE file is what the request's limit measures.
    const pad = 'x'.repeat(8_000)
    routeFetch(fetchSpy, [
      {
        match: '/api/Auth',
        respond: () => jsonResponse({
          Id: 123, Name: 'Bolaget AB', Org: '556699-0011',
          FinancialYears: [{ Id: 2, Start: `${CY}-01-01T00:00:00`, End: `${CY}-12-31T00:00:00` }],
        }),
      },
      { match: '/api/Account', respond: () => wintList([]) },
      { match: '/api/Voucher', respond: () => jsonResponse({ Items: [], Page: 1, NumPerPage: 200, TotalItems: 0, Pad: pad }) },
    ])
    const result = await withExecutionDeadline(Date.now() + 60_000, 'test', () =>
      fetchProviderSieFiles('wint', 'jwt-token', undefined, { stopAtByteLimit: true }),
    { response: 6_000, total: 6_000 })
    expect(result.byteLimited).toBeUndefined()
    expect(result.files.map((f) => f.fiscalYear)).toEqual([CY])
  })

  it('lists the years without loading vouchers, so the preview stops at the byte limit with the year picker', async () => {
    routeFetch(fetchSpy, [
      {
        match: '/api/Auth',
        respond: () => jsonResponse({
          Id: 123, Name: 'Bolaget AB', Org: '556699-0011',
          FinancialYears: [
            { Id: 1, Start: `${CY - 1}-01-01T00:00:00`, End: `${CY - 1}-12-31T00:00:00` },
            { Id: 2, Start: `${CY}-01-01T00:00:00`, End: `${CY}-12-31T00:00:00` },
          ],
        }),
      },
    ])
    const realPaginated = WintClient.prototype.getPaginated
    const paginated = vi.spyOn(WintClient.prototype, 'getPaginated').mockImplementation(function (this: WintClient, ...args: [string, string]) {
      if (String(args[1]).startsWith('/api/Voucher')) return Promise.reject(new ResponseByteLimitExceeded(1))
      if (String(args[1]).startsWith('/api/Account')) return Promise.resolve([])
      return realPaginated.apply(this, args as never)
    } as never)
    let result: Awaited<ReturnType<typeof fetchProviderSieFiles>> | undefined
    try {
      result = await fetchProviderSieFiles('wint', 'jwt-token', undefined, { stopAtByteLimit: true })
    } finally {
      paginated.mockRestore()
    }
    expect(result?.byteLimited).toBe(true)
    expect(result?.files).toEqual([])
    expect(result?.sourceYears.map((fy) => [fy.year, fy.inDefaultSelection])).toEqual([[CY - 1, false], [CY, false]])
  })
})
