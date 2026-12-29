import { afterEach, describe, expect, it, vi } from 'vitest'
import { drawn, redLines, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

import { FileDropzone } from '../file-dropzone'

const file = (name: string) => new File(['x'], name)

async function dropZone(props: { onFile: (file: File) => void; onFiles?: (files: File[]) => void }) {
  const page: Page = await renderHook(() => FileDropzone({ label: 'Pick a file', children: null, ...props }), undefined)
  const zone = () => drawn(page.current).find((el) => el.props.onDrop)!
  return { page, drop: (...files: File[]) => page.act(() => zone().props.onDrop({ preventDefault() {}, dataTransfer: { files } })) }
}

afterEach(() => vi.unstubAllGlobals())

describe('files dropped on a step', () => {
  it('a step for one file gets the one that is dropped', async () => {
    const onFile = vi.fn()
    const { page, drop } = await dropZone({ onFile })
    const statement = file('statement.csv')
    await drop(statement)
    expect(onFile).toHaveBeenCalledExactlyOnceWith(statement)
    expect(redLines(page)).toEqual([])
  })

  it('a step for one file takes none of several and says so, until one is dropped', async () => {
    const onFile = vi.fn()
    const { page, drop } = await dropZone({ onFile })
    await drop(file('january.csv'), file('february.csv'))
    expect(onFile).not.toHaveBeenCalled()
    expect(redLines(page)).toEqual(['one_file_at_a_time'])

    const january = file('january.csv')
    await drop(january)
    expect(onFile).toHaveBeenCalledExactlyOnceWith(january)
    expect(redLines(page)).toEqual([])
  })

  it('a step for several files gets every one', async () => {
    const onFile = vi.fn()
    const onFiles = vi.fn()
    const { page, drop } = await dropZone({ onFile, onFiles })
    const years = [file('2024.se'), file('2025.se')]
    await drop(...years)
    expect(onFiles).toHaveBeenCalledExactlyOnceWith(years)
    expect(onFile).not.toHaveBeenCalled()
    expect(redLines(page)).toEqual([])
  })
})
