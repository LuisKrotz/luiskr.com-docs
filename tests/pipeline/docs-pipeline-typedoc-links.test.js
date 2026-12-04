/**
 * @file docs-pipeline-typedoc-links.test.js
 * @description Covers TypeDoc markdown-link canonicalization for the docs
 * portal — physical module casing becomes canonical lowercase directories.
 */
import { describe, test, expect } from '@jest/globals'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  canonicalizeMarkdownLink,
  canonicalizeMarkdownLinks,
  canonicalizeTypeDocLinks,
} from '../../../../shared/scripts/docs/canonicalize-typedoc-links.mjs'

describe('canonicalize-typedoc-links', () => {
  test('lowercase directory segments while preserving file casing and anchors', () => {
    expect(canonicalizeMarkdownLink('shared/src/App/README.md#mountappshell')).toBe(
      'shared/src/app/README.md#mountappshell'
    )
    expect(canonicalizeMarkdownLink('../Shared/SRC/App/Class.md?plain=1')).toBe(
      '../shared/src/app/Class.md?plain=1'
    )
    expect(canonicalizeMarkdownLink('README.md')).toBe('README.md')
  })

  test('leaves external, hash, and non-markdown targets untouched', () => {
    expect(canonicalizeMarkdownLink('https://example.com/App/README.md')).toBe(
      'https://example.com/App/README.md'
    )
    expect(canonicalizeMarkdownLink('#App')).toBe('#App')
    expect(canonicalizeMarkdownLink('Image.PNG')).toBe('Image.PNG')
  })

  test('rewrites inline markdown links inside documents', () => {
    const source = '[App](shared/src/App/README.md) and [external](https://x.test/App.md)'

    expect(canonicalizeMarkdownLinks(source)).toBe(
      '[App](shared/src/app/README.md) and [external](https://x.test/App.md)'
    )
  })

  test('walks typedoc output recursively and reports rewrite counts', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'typedoc-links-'))

    try {
      fs.mkdirSync(path.join(tmp, 'nested'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'README.md'), '[App](shared/src/App/README.md)')
      fs.writeFileSync(path.join(tmp, 'nested', 'clean.md'), '[App](shared/src/app/README.md)')
      fs.writeFileSync(path.join(tmp, 'nested', 'asset.bin'), 'binary')

      expect(canonicalizeTypeDocLinks(tmp)).toEqual({ files: 2, rewritten: 1 })
      expect(fs.readFileSync(path.join(tmp, 'README.md'), 'utf8')).toBe(
        '[App](shared/src/app/README.md)'
      )
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
