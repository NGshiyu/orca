import type * as Monaco from 'monaco-editor'

type MonarchLanguage = Monaco.languages.IMonarchLanguage

function withBatchRules(language: MonarchLanguage): MonarchLanguage {
  return {
    ...language,
    tokenizer: {
      ...language.tokenizer,
      // Monaco only knows `rem` without an `@`, so `@rem` and `::` comments are read as commands.
      root: [[/^\s*(?:@?rem(?=[\s/]|$)|::).*/, 'comment'], ...language.tokenizer.root],
      // cmd closes a string at `\"` and at the end of its line. A `\"…\"` pair is for another program, and `%1` is complete.
      string: [
        [/^/, { token: '', next: '@popall' }],
        [/\\(?:\\|"[^"]*\\")?|%\d/, 'string'],
        ...language.tokenizer.string,
        [/%/, 'string']
      ]
    }
  }
}

export function registerBatchLanguage(monaco: {
  languages: Pick<typeof Monaco.languages, 'registerTokensProviderFactory'>
}): void {
  // A later factory replaces the one Monaco's own Batch contribution registered.
  monaco.languages.registerTokensProviderFactory('bat', {
    create: async () => {
      const { language } = await import('monaco-editor/esm/vs/basic-languages/bat/bat.js')
      return withBatchRules(language)
    }
  })
}
