/**
 * The onboarding pages stand outside the shell, with no top bar and no padding
 * around them. The dashboard's own fallback is a top bar, whose negative
 * margin pulled the whole page up 16px until the real one came.
 */
export default function OnboardingLoading() {
  return <div className="min-h-dvh bg-background" />
}
