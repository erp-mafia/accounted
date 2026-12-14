/**
 * Which events inside a SettingsFormWrapper form make it dirty: the save bar
 * shows "Osparade ändringar", and closing or reloading the tab asks first.
 *
 * A typed or picked value (an input event) does, and so does a press on a
 * switch: Radix renders a switch as a button, which fires no input event.
 * A control inside the form that saves by itself (a switch with its own
 * PUT) carries `data-saves-itself`, on itself or a parent: what it changes
 * is saved already, so it never makes the form dirty.
 */
export const SAVES_ITSELF_SELECTOR = '[data-saves-itself]'

const SWITCH_SELECTOR = '[role="switch"]:not([disabled])'

/** The element an event came from, when it is one (closest() is what is read). */
function asElement(target: EventTarget | null): Pick<Element, 'closest'> | null {
  const element = target as Pick<Element, 'closest'> | null
  return element && typeof element.closest === 'function' ? element : null
}

/** An input event from `target` makes the form dirty, unless it comes from a control that saves itself. */
export function inputMakesSettingsDirty(target: EventTarget | null): boolean {
  const element = asElement(target)
  return element === null || element.closest(SAVES_ITSELF_SELECTOR) === null
}

/** A click on `target` makes the form dirty when it presses a switch that does not save itself. */
export function clickMakesSettingsDirty(target: EventTarget | null): boolean {
  const element = asElement(target)
  if (element === null) return false
  return element.closest(SWITCH_SELECTOR) !== null && element.closest(SAVES_ITSELF_SELECTOR) === null
}
