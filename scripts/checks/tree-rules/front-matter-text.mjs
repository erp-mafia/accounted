import yaml from 'js-yaml'

/**
 * A line of a markdown header that YAML reads as something other than text.
 *
 * Skills and commands carry their name, description and hint in the YAML
 * header of a markdown file. `argument-hint: [year] [month]` is a list to
 * YAML, `description: Close: the month` a mapping or an error, `title: 2026`
 * a number, and the program that shows the line gets that instead of a text.
 */

const TEXTS = ['name', 'title', 'description', 'argument-hint', 'model']

export default {
  rule: 'front-matter-text',
  says: 'The name, title, description, hint and model in the header of a markdown file are texts to YAML.',
  why: 'The hint of a plugin command was written with square brackets and no quotes, so it was shown as a list of two things.',
  fix: "Put the value in quotes: argument-hint: '[year] [month]'.",
  wants: (file) => file.endsWith('.md'),
  load(file, text) {
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
    if (!header) return null
    let values
    try {
      values = yaml.load(header[1])
    } catch (error) {
      return [{ what: 'header', note: `YAML cannot read it: ${String(error.message).split('\n')[0]}` }]
    }
    if (!values || typeof values !== 'object') return null
    const found = TEXTS.filter((name) => Object.hasOwn(values, name) && typeof values[name] !== 'string').map((name) => ({
      what: name,
      note: `YAML reads it as ${Array.isArray(values[name]) ? 'a list' : values[name] === null ? 'nothing' : `a ${typeof values[name]}`}`,
    }))
    return found.length ? found : null
  },
  find: (files) => [...files].flatMap(([file, found]) => found.map((one) => ({ file, ...one }))),
}
