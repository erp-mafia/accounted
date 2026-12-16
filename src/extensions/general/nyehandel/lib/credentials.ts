import { openAesGcm, sealAesGcm, sha256Key } from '@/lib/crypto/aes-gcm'
import type { NyehandelConnection } from '../types'
import type { NyehandelCredentials } from './api-client'

/**
 * At-rest encryption of the client id and secret of a store's API
 * integration: AES-256-GCM (lib/crypto/aes-gcm.ts) with an env key of its own,
 * base64url encoded. The key is the deployment's, not the tenant's: what makes
 * a row useless off the server is that the key never leaves the environment.
 */
const KEY_VARIABLE = 'NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY'

/** Whether the integration is configured on this deployment. */
export function isNyehandelConfigured(): boolean {
  return Boolean(process.env.NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY)
}

function encryptionKey(): Buffer {
  const key = process.env.NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY
  if (!key) throw new Error(`${KEY_VARIABLE} is required`)
  return sha256Key(key)
}

export function encryptCredential(plaintext: string): string {
  return sealAesGcm(encryptionKey(), plaintext).toString('base64url')
}

export function decryptCredential(ciphertext: string): string {
  return openAesGcm(encryptionKey(), Buffer.from(ciphertext, 'base64url'))
}

/** The decrypted credentials of a connection that has them. */
export function credentialsOf(
  connection: Pick<NyehandelConnection, 'store_identifier' | 'client_id_encrypted' | 'client_secret_encrypted'>,
): NyehandelCredentials {
  const { client_id_encrypted: clientId, client_secret_encrypted: clientSecret } = connection
  if (!clientId || !clientSecret) throw new Error('Connection has no stored credentials')
  return {
    identifier: connection.store_identifier,
    clientId: decryptCredential(clientId),
    clientSecret: decryptCredential(clientSecret),
  }
}
