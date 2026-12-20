import { WaysInSettingsContent } from '@/components/settings/sections/WaysInSettingsContent'
import { readKallorHintClosed } from '../../kallor-ui-state'

export default async function WaysInSettingsPage() {
  return <WaysInSettingsContent hintClosed={await readKallorHintClosed()} />
}
