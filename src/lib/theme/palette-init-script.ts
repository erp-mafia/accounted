import {
  CUSTOM_PALETTE_CSS_STORAGE_KEY,
  CUSTOM_PALETTE_PREFIX,
  CUSTOM_PALETTE_STYLE_ID,
  DEFAULT_PALETTE,
  PALETTE_STORAGE_KEY,
  PALETTE_VALUES,
} from './palettes'

const DECLARATIONS = '(?:--[a-z-]+:\\d{1,3} \\d{1,3}% \\d{1,3}%(?: / (?:0|1|0?\\.\\d{1,3}))?;)*'

/**
 * The CSS of a palette a person made (customPaletteCss) and nothing else: its
 * two blocks, holding only custom properties with colour values. The no-flash
 * script applies a stored copy only when all of it matches, so what is in
 * storage can never carry anything but colours into the page. Text, not a
 * RegExp: the script builds its own.
 */
export const CUSTOM_PALETTE_CSS_PATTERN = `^:root\\[data-palette="custom"\\]\\{${DECLARATIONS}\\}\\.dark\\[data-palette="custom"\\]\\{${DECLARATIONS}\\}$`

/**
 * The no-flash script PaletteProvider renders at the top of the body: it puts
 * the chosen palette on <html> before the first paint. A shipped palette is a
 * data-palette value; a palette a person made also needs its CSS, which the
 * script takes from the copy kept in storage (CUSTOM_PALETTE_CSS_STORAGE_KEY)
 * when that copy is the chosen palette's and matches
 * CUSTOM_PALETTE_CSS_PATTERN. Anything else leaves the default palette.
 * ES5 on purpose: it runs before any bundle, in every browser the app opens in.
 */
export function paletteInitScript(): string {
  return `(function () {
  var palette = ${JSON.stringify(DEFAULT_PALETTE)};
  try {
    var stored = window.localStorage.getItem(${JSON.stringify(PALETTE_STORAGE_KEY)});
    if (${JSON.stringify(PALETTE_VALUES)}.indexOf(stored) !== -1) {
      palette = stored;
    } else if (typeof stored === 'string' && stored.indexOf(${JSON.stringify(CUSTOM_PALETTE_PREFIX)}) === 0) {
      var saved = JSON.parse(window.localStorage.getItem(${JSON.stringify(CUSTOM_PALETTE_CSS_STORAGE_KEY)}) || 'null');
      if (saved && ${JSON.stringify(CUSTOM_PALETTE_PREFIX)} + saved.id === stored && typeof saved.css === 'string' && new RegExp(${JSON.stringify(CUSTOM_PALETTE_CSS_PATTERN)}).test(saved.css)) {
        var el = document.getElementById(${JSON.stringify(CUSTOM_PALETTE_STYLE_ID)}) || document.createElement('style');
        el.id = ${JSON.stringify(CUSTOM_PALETTE_STYLE_ID)};
        el.textContent = saved.css;
        document.head.appendChild(el);
        palette = 'custom';
      }
    }
  } catch (_) {}
  document.documentElement.dataset.palette = palette;
})();
`
}
