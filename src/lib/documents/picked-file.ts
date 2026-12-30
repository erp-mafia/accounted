/**
 * For the browser, before it asks its lists about a picked or dropped file:
 * the same file, called by what its content shows. One the browser gave no
 * type, or another one, is then taken here as the server takes it. A folder
 * or a file that cannot be read comes back as it was.
 */
export async function withContentType(file: File): Promise<File> {
  try {
    // Loaded with the first file, not with the page: pages that take files have a JavaScript budget.
    const { uploadedFileType } = await import('./uploaded-file-type')
    const type = await uploadedFileType(file)
    return type === file.type ? file : new File([file], file.name, { type, lastModified: file.lastModified })
  } catch {
    // Not swallowed: the lists refuse a folder, and sending an unreadable file says that it is.
    // A file whose reader could not be loaded goes by its label; the server reads the content anyway.
    return file
  }
}

/**
 * The files of a picked folder that are one of `types`, by what the browser
 * called them or by what their content shows, each called by its content.
 */
export async function filesOfTypes(files: readonly File[], types: ReadonlySet<string>): Promise<File[]> {
  const kept = await Promise.all(
    files.map(async (file) => {
      const shown = await withContentType(file)
      return types.has(file.type) || types.has(shown.type) ? shown : null
    }),
  )
  return kept.filter((file) => file !== null)
}
