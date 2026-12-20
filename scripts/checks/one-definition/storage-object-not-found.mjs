export default {
  rule: 'storage-object-not-found',
  says: 'A storage download error means the object is gone only when storage answered "not found" for the key (a 404, the 400 with statusCode "404", or InvalidKey); a 5xx, 429, 401, 403 or no answer says nothing about the object.',
  home: 'src/lib/core/documents/storage-key.ts: isObjectNotFound',
  why: 'The integrity cron read "not found" by itself while the document read job retried a missing object four more times and could not tell it from a gateway timeout.',
  match: [/statusCode\s*===\s*'404'/, /NoSuchKey/],
  sanctioned: ['lib/core/documents/storage-key.ts'],
  allowed: {},
}
