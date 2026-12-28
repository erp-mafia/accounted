import { afterEach, describe, expect, it, vi } from 'vitest'
import { drawn, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string, values?: { count?: number }) => (values?.count === undefined ? key : `${key}:${values.count}`)
  return { useLocale: () => 'sv', useTranslations: () => t }
})

import { FileDropzone } from '@/components/ui/file-dropzone'
import { ImportDropZone } from '../ImportDropZone'

const sie = (year: number) => new File([`#FLAGGA 0\n#SIETYP 4\n#RAR 0 ${year}0101 ${year}1231\n`], `books-${year}.se`)
const bank = (month: string) =>
  new File(
    [`Bokföringsdag;Valutadag;Verifikationsnummer;Text;Belopp;Saldo\n2025-${month}-15;2025-${month}-15;12345;KAFFE;-99,00;12345,67`],
    `seb-${month}.csv`,
  )
const pdf = (name: string) => new File(['%PDF-1.4'], name, { type: 'application/pdf' })

/** Drops the files on the import page's first screen, through the zone it draws. */
async function dropOnFirstScreen(...files: File[]) {
  const onOpen = vi.fn()
  const page: Page = await renderHook(() => ImportDropZone({ onOpen }), undefined)
  const zone = drawn(page.current).find((el) => el.type === FileDropzone)!
  const inner: Page = await renderHook(() => FileDropzone(zone.props as Parameters<typeof FileDropzone>[0]), undefined)
  await inner.act(() => drawn(inner.current).find((el) => el.props.onDrop)!.props.onDrop({ preventDefault() {}, dataTransfer: { files } }))
  // The files are read before the zone answers.
  await page.act(() =>
    vi.waitFor(() => {
      if (onOpen.mock.calls.length === 0 && drawn(page.current).some((el) => textOf(el).startsWith('drop_reading') || textOf(el).startsWith('sie_upload.reading_files'))) {
        throw new Error('still reading')
      }
    }),
  )
  return { onOpen, says: () => drawn(page.current).map(textOf).join(' '), page }
}

afterEach(() => vi.unstubAllGlobals())

describe("files dropped on the import page's first screen", () => {
  it('hands every one of several SIE files to the SIE import', async () => {
    const years = [sie(2023), sie(2024), sie(2025)]
    const { onOpen } = await dropOnFirstScreen(...years)
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ mode: 'sie' }, years)
  })

  it('hands one file to the import that reads it', async () => {
    const year = sie(2025)
    expect((await dropOnFirstScreen(year)).onOpen).toHaveBeenCalledExactlyOnceWith({ mode: 'sie' }, [year])
    const month = bank('01')
    expect((await dropOnFirstScreen(month)).onOpen).toHaveBeenCalledExactlyOnceWith({ mode: 'bank' }, [month])
  })

  it('opens nothing for several bank files and says why', async () => {
    const { onOpen, says } = await dropOnFirstScreen(bank('01'), bank('02'))
    expect(onOpen).not.toHaveBeenCalled()
    expect(says()).toContain('drop_refused_several:2')
  })

  it('opens nothing for a SIE file among other files and says why', async () => {
    const { onOpen, says } = await dropOnFirstScreen(sie(2025), bank('01'), pdf('receipt.pdf'))
    expect(onOpen).not.toHaveBeenCalled()
    expect(says()).toContain('drop_refused_several:3')
  })

  it('says of several PDFs what it says of one, with how many there are', async () => {
    const { onOpen, says } = await dropOnFirstScreen(pdf('a.pdf'), pdf('b.pdf'))
    expect(onOpen).not.toHaveBeenCalled()
    const said = says()
    expect(said).toContain('underlag_title')
    expect(said).not.toContain('drop_refused')
  })
})
