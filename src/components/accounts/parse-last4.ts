/** The card numbers typed in one field, apart by comma or space: their last four digits, deduplicated; [] for none, null when one is not four digits. */
export function parseLast4(value: string): string[] | null {
  const parts = value.split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) return []
  return parts.every((part) => part.length === 4 && /^\d+$/.test(part)) ? [...new Set(parts)] : null
}
