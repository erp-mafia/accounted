import { useEffect, useRef } from 'react'

/**
 * Reads the file the import page handed to a step, once: the page's drop zone
 * chose the import, and its upload step reads the file as if it had been
 * dropped there. `ready` holds the read until what it depends on has loaded.
 * `onTaken` tells the page the file is being read, so a step that mounts
 * again (another register, a new import) starts empty.
 */
export function useInitialFile(
  file: File | null | undefined,
  read: (file: File) => void,
  options: { ready?: boolean; onTaken?: () => void } = {},
) {
  const { ready = true, onTaken } = options
  const taken = useRef(false)
  useEffect(() => {
    if (!file || !ready || taken.current) return
    taken.current = true
    onTaken?.()
    read(file)
  }, [file, ready, read, onTaken])
}
