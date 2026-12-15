import { WalletIcon } from '@/components/icons'
import { ImgLogo } from '@/components/settings/ConnectionLogo'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'

/**
 * A payment provider's logo, found by its name among the marks the app ships
 * (bank-logos.ts), or the wallet when there is none or the name is null.
 */
export function PaymentProviderMark({ name }: { name: string | null }) {
  const logo = bankLogoUrl(name)
  return logo ? <ImgLogo src={logo} /> : <WalletIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
}
