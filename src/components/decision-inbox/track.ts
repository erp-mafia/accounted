'use client'

import { captureAnalyticsEvent } from '@/lib/analytics/client'
import type { InkorgEvent, InkorgEventProperties } from '@/lib/worklist/inkorg-events'

/** Sends one of the Inkorg's events (lib/worklist/inkorg-events.ts), where analytics runs. Never throws. */
export function trackInkorg(event: InkorgEvent, properties: InkorgEventProperties = {}): void {
  captureAnalyticsEvent(event, properties)
}
