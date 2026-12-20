export default {
  rule: 'article-line-price',
  says: 'An article picked on a line gives it its price; an article without a price (0) leaves a price that already stands on the line.',
  home: 'src/lib/articles/line-price.ts: articleLinePrice',
  why: 'Three forms each wrote the article price onto the line as it stood, so picking an article without a price turned the typed price into 0.',
  match: [
    // setValue(`items.${index}.unit_price`, Number(article.price_excl_vat) || 0)
    /\bunit_price[`'"]\s*,\s*(?:Number|String)?\(?\s*[\w$]+\??\.price_excl_vat\b/,
    // { unit_price: String(article.price_excl_vat) }
    /\bunit_price\s*:\s*(?:Number|String)?\(?\s*[\w$]+\??\.price_excl_vat\b/,
  ],
  sanctioned: ['lib/articles/line-price.ts'],
  allowed: {},
}
