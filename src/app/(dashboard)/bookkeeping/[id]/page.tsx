import JournalEntryDetail from '@/components/bookkeeping/JournalEntryDetail'
import { redirectInvoicerOffPage } from '../../request-context'
import { getInitialJournalEntryDetail } from './initial-data'

export default async function JournalEntryDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  // Before the seed read, and outside it: its catch would swallow the redirect.
  await redirectInvoicerOffPage()
  const seed = await getInitialJournalEntryDetail(id)
  return <JournalEntryDetail id={id} initialCompanyId={seed?.companyId} initialData={seed?.data} />
}
