/**
 * A stored file without content. An import from another system could archive
 * one: it is kept like every document on a verifikat, but there is nothing in
 * it to read, so it is not the verifikat's underlag. A size that was never
 * recorded says nothing, and the file counts.
 *
 * The SQL mirror is the file_size_bytes condition of
 * verifikat_without_documents, list_verifikat_missing_underlag and
 * transactions_without_documents.
 */
export function isEmptyFile(document: { file_size_bytes?: number | null }): boolean {
  return document.file_size_bytes === 0
}
