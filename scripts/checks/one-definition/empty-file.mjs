export default {
  rule: 'empty-file',
  says: 'A stored file of 0 bytes is kept and listed, but is not the underlag of its verifikat. A file whose size was never recorded counts.',
  home: 'src/lib/core/documents/empty-file.ts: isEmptyFile',
  why: 'A list that forgot it would call a verifikat backed by a file with nothing in it, while another list says that the underlag is missing.',
  match: [/\bfile_size_bytes\s*[!=]==?\s*0\b/, /\.(?:neq|gt|eq)\('file_size_bytes', 0\)/],
  sanctioned: ['lib/core/documents/empty-file.ts'],
}
