import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { readDevelopmentModel } from '../development-model'

// The model the K3 principles note reads when the books do not show it (K3 18.7).
describe('readDevelopmentModel', () => {
  it('reads the model recorded on the company, and none for anything else', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany([
      { data: { development_expenditure_model: 'capitalise' } },
      { data: { development_expenditure_model: 'expense' } },
      { data: { development_expenditure_model: null } },
      { data: { development_expenditure_model: 'annat' } },
      { data: null },
    ])
    const read = () => readDevelopmentModel(mock.supabase as never, 'company-1')
    expect(await read()).toBe('capitalise')
    expect(await read()).toBe('expense')
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    expect(mock.findCall('companies', 'eq')).toEqual(['id', 'company-1'])
  })

  it('says so when the company cannot be read', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ error: { message: 'timeout' } })
    await expect(readDevelopmentModel(mock.supabase as never, 'company-1')).rejects.toThrow('Kunde inte läsa redovisningsprinciperna: timeout')
  })
})
