export default {
  rule: 'request-form-unreadable',
  says: 'A request body that cannot be read as a form answers 400, never a 500: a door reads its form through readFormOr400 (REQUEST_FORM_UNREADABLE), or catches the read itself and answers its own 400.',
  home: 'src/lib/api/read-form.ts: readFormOr400',
  why: 'request.formData() throws on a multipart body with no boundary or one cut off before its end, and fifteen upload doors read it bare, so such a request reached the catch-all as a 500.',
  match: [
    // const form = await request.formData(): a bare read whose throw nothing
    // catches. A read with .catch() or inside try/catch assigns differently.
    /\b(?:const|let|var)\s+\w+\s*(?::\s*FormData\s*)?=\s*await\s+\w+(?:\.clone\(\))?\.formData\(\)(?!\s*\.catch)/,
  ],
  sanctioned: ['lib/api/read-form.ts'],
}
