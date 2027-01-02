import type * as Monaco from 'monaco-editor'
import { compile } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchCompile.js'
import { MonarchTokenizer } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchLexer.js'
import { expect, it } from 'vitest'
import { registerBatchLanguage } from './register-batch'

async function readBatch(lines: string[]): Promise<string[]> {
  let factory: Monaco.languages.TokensProviderFactory | undefined
  registerBatchLanguage({
    languages: {
      registerTokensProviderFactory: (_id, value) => {
        factory = value
        return { dispose() {} }
      }
    }
  })
  const grammar = compile('bat', await factory!.create())
  const tokenizer = new MonarchTokenizer({}, {}, 'bat', grammar, {
    getValue: () => 20_000,
    onDidChangeConfiguration: () => ({ dispose() {} })
  })
  let state = tokenizer.getInitialState()
  return lines.map((line) => {
    const { tokens, endState } = tokenizer.tokenize(line, true, state)
    state = endState
    const kinds = tokens.flatMap(({ type }) => type.replace('.bat', '') || [])
    return `${line.trim()} => ${kinds.join(' ')}`
  })
}

// The parser must skip a whole comment: words, quotes and brackets in it are not code.
it('reads rem, @rem and :: lines of a Batch file as comments', async () => {
  const read = await readBatch([
    'rem Set the path if it is not defined',
    '@REM Execute Gradle',
    '@rem',
    ":: Don't start (yet) for %USER%",
    '  ::::::',
    ':end',
    '@remove %1',
    'set remote=1'
  ])
  expect(read).toEqual([
    'rem Set the path if it is not defined => comment',
    '@REM Execute Gradle => comment',
    '@rem => comment',
    ":: Don't start (yet) for %USER% => comment",
    ':::::: => comment',
    ':end => metatag',
    '@remove %1 => number',
    'set remote=1 => keyword.set delimiter number'
  ])
})

// A string left open would hide the code and comments below it.
it('ends a Batch string at its quote or at the end of the line', async () => {
  const read = await readBatch([
    'set "BIN=C:\\demo\\bin\\"',
    'if exist "%BIN%\\" echo "found"',
    ':: a comment',
    'echo "open %BIN%',
    'pause',
    'call "\\%~nx0" "\\%1_%PORT%"',
    'powershell "echo \\"hi\\" there"'
  ])
  expect(read).toEqual([
    'set "BIN=C:\\demo\\bin\\" => keyword.set string',
    'if exist "%BIN%\\" echo "found" => keyword.if keyword.exist string variable string keyword.echo string',
    ':: a comment => comment',
    'echo "open %BIN% => keyword.echo string variable',
    'pause => keyword.pause',
    'call "\\%~nx0" "\\%1_%PORT%" => keyword.call string string variable string',
    'powershell "echo \\"hi\\" there" => string'
  ])
})
