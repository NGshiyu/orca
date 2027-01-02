import type * as Monaco from 'monaco-editor'
import { compile } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchCompile.js'
import { MonarchTokenizer } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchLexer.js'
import { expect, it } from 'vitest'
import { registerElixirLanguage } from './register-elixir'

// A string the parser reads as a key has no end, so all the code below it becomes part of the key.
it('tells an Elixir string that contains quotes or is in a binary from a quoted key', async () => {
  let factory: Monaco.languages.TokensProviderFactory | undefined
  registerElixirLanguage({
    languages: {
      registerTokensProviderFactory: (_id, value) => {
        factory = value
        return { dispose() {} }
      }
    }
  })
  const grammar = compile('elixir', await factory!.create())
  const tokenizer = new MonarchTokenizer({}, {}, 'elixir', grammar, {
    getValue: () => 20_000,
    onDidChangeConfiguration: () => ({ dispose() {} })
  })
  const elixir = [
    String.raw`"{\"id\":1}"`,
    String.raw`'{\'id\':1}'`,
    '"#{join(ids, ":")}"',
    'user',
    '<<"id"::binary>>',
    '"a b": 1',
    String.raw`"a \"b\"": 1`,
    '"#{f("a")}": 1',
    "'a b': 1"
  ]
  let state = tokenizer.getInitialState()
  const read = elixir.map((line) => {
    const { tokens, endState } = tokenizer.tokenize(line, true, state)
    state = endState
    const kinds = tokens.flatMap(
      ({ type }) => type.replace('.elixir', '').replace('white', '') || []
    )
    return `${line} => ${kinds.join(' ')}`
  })
  expect(read).toEqual([
    String.raw`"{\"id\":1}" => string.delimiter string constant.character.escape string constant.character.escape string string.delimiter`,
    String.raw`'{\'id\':1}' => string.delimiter string constant.character.escape string constant.character.escape string string.delimiter`,
    '"#{join(ids, ":")}" => string.delimiter delimiter.bracket.embed function.call delimiter.parenthesis identifier punctuation string.delimiter string string.delimiter delimiter.parenthesis delimiter.bracket.embed string.delimiter',
    'user => identifier',
    '<<"id"::binary>> => delimiter.angle.special string.delimiter string string.delimiter operator identifier delimiter.angle.special',
    '"a b": 1 => constant.delimiter constant constant.delimiter number',
    String.raw`"a \"b\"": 1 => constant.delimiter constant constant.character.escape constant constant.character.escape constant.delimiter number`,
    '"#{f("a")}": 1 => constant.delimiter delimiter.bracket.embed function.call delimiter.parenthesis string.delimiter string string.delimiter delimiter.parenthesis delimiter.bracket.embed constant.delimiter number',
    "'a b': 1 => constant.delimiter constant constant.delimiter number"
  ])
})
