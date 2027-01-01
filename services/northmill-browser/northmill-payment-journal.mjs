import { open, rename, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { paymentIntent, paymentStorageStem } from './northmill-payments.mjs'

/** Durable bank identifiers and outcomes only. Authentication and BankID tokens never go here. */
export class PaymentJournal {
  constructor(root) { this.root = root }
  path(intent) {
    const checked = paymentIntent(intent)
    return join(this.root, checked.companyId, `${paymentStorageStem(checked)}.state.json`)
  }
  async read(intent) {
    try { return JSON.parse(await readFile(this.path(intent), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  async write(intent, state) {
    const path = this.path(intent), directory = join(this.root, paymentIntent(intent).companyId)
    await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    const temporary = `${path}.${randomUUID()}.tmp`
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify({ intent: paymentIntent(intent), transactionId: state.transactionId ?? null,
        batchId: state.batchId ?? null, state: state.state,
        ...(state.product ? { product: state.product } : {}), ...(state.bankReceipt ? { bankReceipt: state.bankReceipt } : {}), updatedAt: new Date().toISOString() }))
      await file.sync()
    } finally { await file.close() }
    await rename(temporary, path)
    const parent = await open(directory, 'r')
    try { await parent.sync() } finally { await parent.close() }
  }
}
