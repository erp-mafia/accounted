import { redirect } from 'next/navigation'
import { BYRA_SIGNUP_ACCESS_HREF } from '@/lib/navigation/settings-sections'

/**
 * Registrering, who may create an account on the byrå's domain, lived here;
 * it is a group of the byrå's settings page Varumärke och inloggning now.
 * This address keeps answering for the links that point at it.
 */
export default function ClientsAccessRedirect() {
  redirect(BYRA_SIGNUP_ACCESS_HREF)
}
