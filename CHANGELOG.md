# Changelog

All notable changes to **PrismCop** will be documented in this file.

## [0.2.0] - 2026-12-06

### Added
- **Zero-Ruby CI CLI (`prismcop` / `dist/cli.js`):** Standalone executable bundled with `@ruby/prism` WASM sharing the exact LSP linting engine, supporting `--format text|json|github` (with `^^^` caret frames and `GITHUB_ACTIONS` auto-detection), `--auto-correct` (`-a`), `--only`, `--except`, `--config`, `--target-ruby-version`, `--fail-level`, `--no-color`, `--stdin`, and standard RuboCop exit codes (`0`, `1`, `2`).
- **6 New Cops with Safe Auto-Fixes:** `Style/FrozenStringLiteralComment`, `Layout/TrailingWhitespace`, `Style/RedundantReturn`, `Performance/Detect`, `Performance/Count`, and `Performance/FlatMap`.
- **Enhanced LSP Quick-Fixes:** Safe multi-line expansion auto-fix for `SyntaxCompat/EndlessMethod` and universal `Disable <Cop/Name> for this line` quick-fix action on every suppressible diagnostic.
- **Configuration & Directive Parity:** Added `.prismcop.yml` discovery (taking precedence over `.rubocop.yml`), `prismcop.configPath` setting, `# prismcop:disable` / `# prismcop:enable` / `# prismcop:todo` directives, per-cop `EnforcedStyle` options, and expanded default exclusions (`vendor/**`, `node_modules/**`, `tmp/**`, `log/**`, `db/schema.rb`, `bin/**`, `.git/**`).
- **CI End-to-End Verification:** Updated GitHub Actions workflow to verify `dist/cli.js` and run `node dist/cli.js --format github test/fixtures/` on every push/PR.

## [0.1.2] - 2026-12-06

### Added
- Real-time Ruby syntax error diagnostics (`Lint/Syntax`) mapped directly from `@ruby/prism` `parseResult.errors` (including unclosed `def`, class, module, and block definitions) while keeping fault-tolerant rule execution intact.

## [0.1.1] - 2026-12-06

### Added
- Added PrismCop extension logo icon.

## [0.1.0] - 2026-12-06

### Added
- Zero-dependency Ruby & Ruby on Rails Language Server powered by `@ruby/prism` WebAssembly (`~2.1.0`).
- Multi-Ruby target version detection (`2.1` through `3.4+`) across VS Code resource settings, `.rubocop.yml`, `.ruby-version`, `.tool-versions`, `Gemfile.lock`, and `Gemfile`.
- `.rubocop.yml` compatibility including local `inherit_from` (`.rubocop_todo.yml`), `AllCops.Exclude`, default vendor/tmp/git exclusions, per-cop `Exclude`/`Include` globs, department-level disables, `Severity` overrides, and `!ruby/*` YAML tag tolerance.
- Inline `# rubocop:disable`, `# rubocop:enable`, and `# rubocop:todo` support for individual cops, departments, and `all`.
- Iterative stack-safe single-pass AST engine with per-rule fault isolation and UTF-8 byte-to-UTF-16 range mapping.
- 20 curated rules across `SyntaxCompat/*`, `Lint/*`, `Rails/*`, and `Security/*`.
- Document-versioned `TextDocumentEdit` quick-fixes with safe/unsafe separation (`prismcop.fixAll.includeUnsafe`).
