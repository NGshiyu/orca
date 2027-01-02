import type * as Monaco from 'monaco-editor'

type MonarchLanguage = Monaco.languages.IMonarchLanguage

// Monaco took the `":` inside `"{\"id\":1}"` or `"#{join(ids, ":")}"` for the end of a key such as `"id": 1`.
// Each character matches in only one way: on a line with many `#{}`, Monaco's pattern took minutes.
function withExactQuotedKeys(language: MonarchLanguage): MonarchLanguage {
  const [plainKey] = language.tokenizer.keywordsShorthand
  return {
    ...language,
    tokenizer: {
      ...language.tokenizer,
      keywordsShorthand: [
        plainKey,
        [
          /"(?=(?:[^"\\#]|\\.|#(?!\{)|#\{[^}]*\})*":(?!:))/,
          { token: 'constant.delimiter', next: '@doubleQuotedStringKeyword' }
        ],
        [
          /'(?=(?:[^'\\#]|\\.|#(?!\{)|#\{[^}]*\})*':(?!:))/,
          { token: 'constant.delimiter', next: '@singleQuotedStringKeyword' }
        ]
      ]
    }
  }
}

export function registerElixirLanguage(monaco: {
  languages: Pick<typeof Monaco.languages, 'registerTokensProviderFactory'>
}): void {
  // A later factory replaces the one Monaco's own Elixir contribution registered.
  monaco.languages.registerTokensProviderFactory('elixir', {
    create: async () => {
      const { language } = await import('monaco-editor/esm/vs/basic-languages/elixir/elixir.js')
      return withExactQuotedKeys(language)
    }
  })
}
