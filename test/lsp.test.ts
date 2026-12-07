import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodeActionKind,
  DiagnosticSeverity,
  TextDocumentEdit,
} from "vscode-languageserver/node";
import { applyFixes, FixerStore } from "../server/src/fixer.js";
import { SourceMapper } from "../server/src/parser.js";
import {
  isWatchedConfigFile,
  WorkspaceManager,
} from "../server/src/workspaceManager.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorkspaceManager — multi-root config, upward walk, symlinks & untitled URIs", () => {
  it("caches WorkspaceConfig independently per root and supports per-folder settings (M2)", async () => {
    const legacyRoot = createTempDir("prismcop-legacy-");
    const modernRoot = createTempDir("prismcop-modern-");

    writeFileSync(path.join(legacyRoot, ".ruby-version"), "2.1.5\n", "utf8");
    writeFileSync(path.join(modernRoot, ".ruby-version"), "3.2.2\n", "utf8");
    mkdirSync(path.join(legacyRoot, "app/models"), { recursive: true });
    mkdirSync(path.join(modernRoot, "app/models"), { recursive: true });

    const manager = new WorkspaceManager();
    const legacyFolderUri = pathToFileURL(legacyRoot).href;
    const modernFolderUri = pathToFileURL(modernRoot).href;
    manager.setWorkspaceFolders([legacyFolderUri, modernFolderUri]);

    const legacyUri = pathToFileURL(
      path.join(legacyRoot, "app/models/user.rb")
    ).href;
    const modernUri = pathToFileURL(
      path.join(modernRoot, "app/models/user.rb")
    ).href;

    const code = "# frozen_string_literal: true\nuser&.name\n";

    const legacyDiags = await manager.validateDocument(legacyUri, code, 1);
    const modernDiags = await manager.validateDocument(modernUri, code, 1);

    expect(legacyDiags.map((d) => d.code)).toEqual([
      "SyntaxCompat/SafeNavigation",
    ]);
    expect(modernDiags).toHaveLength(0);
    expect(manager.hasCachedConfig(legacyRoot)).toBe(true);
    expect(manager.hasCachedConfig(modernRoot)).toBe(true);

    // Override targetRubyVersion ONLY for modernRoot to 2.1 via folder-scoped setting
    manager.setFolderSettings(modernFolderUri, { targetRubyVersion: "2.1" });
    const modernOverridden = await manager.validateDocument(modernUri, code, 2);
    expect(modernOverridden.map((d) => d.code)).toEqual([
      "SyntaxCompat/SafeNavigation",
    ]);
  });

  it("walks upward to find nearest .rubocop.yml in monorepos and single-file mode, and normalizes symlinks (M1, H6)", async () => {
    const monoRoot = createTempDir("prismcop-mono-");
    writeFileSync(path.join(monoRoot, ".ruby-version"), "3.2.2\n", "utf8");

    const subApp = path.join(monoRoot, "apps/legacy_api");
    mkdirSync(path.join(subApp, "app/models"), { recursive: true });
    writeFileSync(
      path.join(subApp, ".rubocop.yml"),
      "AllCops:\n  TargetRubyVersion: 2.1\n",
      "utf8"
    );

    // Symlink workspace folder pointing at monoRoot
    const linkHolder = createTempDir("prismcop-symlink-");
    const linkedMonoRoot = path.join(linkHolder, "workspace-link");
    symlinkSync(monoRoot, linkedMonoRoot);

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(linkedMonoRoot).href]);

    // Open file via real path while workspace was registered via symlink
    const subFileUri = pathToFileURL(
      path.join(subApp, "app/models/account.rb")
    ).href;
    const diags = await manager.validateDocument(subFileUri, "user&.name\n", 1);
    expect(diags.map((d) => d.code)).toEqual(["SyntaxCompat/SafeNavigation"]);

    // Single-file mode (no workspace folders registered) still walks up to subApp/.rubocop.yml
    const singleFileManager = new WorkspaceManager();
    const singleDiags = await singleFileManager.validateDocument(
      subFileUri,
      "user&.name\n",
      1
    );
    expect(singleDiags.map((d) => d.code)).toEqual([
      "SyntaxCompat/SafeNavigation",
    ]);

    // `untitled:Untitled-1` skips disk config lookup cleanly without crashing
    const untitledDiags = await singleFileManager.validateDocument(
      "untitled:Untitled-1",
      "# frozen_string_literal: true\nbinding.pry\n",
      1
    );
    expect(untitledDiags.map((d) => d.code)).toEqual(["Lint/Debugger"]);
  });

  it("invalidates cached config and re-lints when watched config files change", async () => {
    const root = createTempDir("prismcop-watch-");
    const rubyVersionPath = path.join(root, ".ruby-version");
    const rubocopPath = path.join(root, ".rubocop.yml");
    const todoPath = path.join(root, ".rubocop_todo.yml");
    const toolVersionsPath = path.join(root, ".tool-versions");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const fileUri = pathToFileURL(path.join(root, "app/models/user.rb")).href;

    expect(isWatchedConfigFile(pathToFileURL(todoPath).href)).toBe(true);
    expect(isWatchedConfigFile(pathToFileURL(toolVersionsPath).href)).toBe(true);

    writeFileSync(rubyVersionPath, "2.1.5\n", "utf8");

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(root).href]);

    const initial = await manager.validateDocument(fileUri, "user&.name\n", 1);
    expect(initial.map((d) => d.code)).toEqual(["SyntaxCompat/SafeNavigation"]);

    writeFileSync(rubyVersionPath, "3.2.2\n", "utf8");
    const watchedUri = pathToFileURL(rubyVersionPath).href;
    expect(isWatchedConfigFile(watchedUri)).toBe(true);

    manager.invalidateConfigForUri(watchedUri);
    expect(manager.hasCachedConfig(root)).toBe(false);

    const afterUpgrade = await manager.validateDocument(
      fileUri,
      "# frozen_string_literal: true\nuser&.name\n",
      2
    );
    expect(afterUpgrade).toHaveLength(0);

    const badCode = '# frozen_string_literal: true\nputs "debug"\n';
    const beforeExclude = await manager.validateDocument(fileUri, badCode, 3);
    expect(beforeExclude.map((d) => d.code)).toEqual(["Rails/Output"]);

    writeFileSync(
      rubocopPath,
      "AllCops:\n  Exclude:\n    - app/models/**/*\n",
      "utf8"
    );
    manager.invalidateConfigForUri(pathToFileURL(rubocopPath).href);

    const afterExclude = await manager.validateDocument(fileUri, badCode, 4);
    expect(afterExclude).toHaveLength(0);
    expect(
      manager.getCodeActions(fileUri, {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 10 },
      })
    ).toHaveLength(0);
  });

  it("clears diagnostics and code actions when prismcop.enable is false or document closes", async () => {
    const root = createTempDir("prismcop-disable-");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const fileUri = pathToFileURL(path.join(root, "app/models/user.rb")).href;

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(root).href]);

    const diags = await manager.validateDocument(
      fileUri,
      '# frozen_string_literal: true\nputs "hi"\n',
      1
    );
    expect(diags).toHaveLength(1);

    manager.updateSettings({ enable: false });
    const disabledDiags = await manager.validateDocument(
      fileUri,
      'puts "hi"',
      2
    );
    expect(disabledDiags).toHaveLength(0);

    manager.updateSettings({ enable: true });
    await manager.validateDocument(fileUri, 'puts "hi"', 3);
    manager.clearDocument(fileUri);
    expect(
      manager.getCodeActions(fileUri, {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 5 },
      })
    ).toHaveLength(0);
  });

  it("emits LSP Lint/Syntax Error diagnostics for unclosed Ruby syntax without crashing rules", async () => {
    const root = createTempDir("prismcop-syntax-");
    mkdirSync(path.join(root, "app/controllers"), { recursive: true });
    const fileUri = pathToFileURL(
      path.join(root, "app/controllers/samples_controller.rb")
    ).href;

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(root).href]);

    const diagnostics = await manager.validateDocument(
      fileUri,
      "def new\n  samples",
      1
    );

    const syntaxDiags = diagnostics.filter((d) => d.code === "Lint/Syntax");
    expect(syntaxDiags.length).toBeGreaterThan(0);
    expect(syntaxDiags[0]).toMatchObject({
      severity: DiagnosticSeverity.Error,
      source: "PrismCop",
      code: "Lint/Syntax",
    });
    expect(syntaxDiags[0]?.message.length).toBeGreaterThan(0);
    expect(syntaxDiags[0]?.range.start.line).toBeGreaterThanOrEqual(0);
  });
});

describe("onCodeAction (versioned QuickFix + safe/unsafe SourceFixAll)", () => {
  it("returns versioned QuickFix and safe-only SourceFixAll by default, or all fixes when fixAllIncludeUnsafe is true", async () => {
    const root = createTempDir("prismcop-actions-");
    writeFileSync(path.join(root, ".ruby-version"), "3.0.6\n", "utf8");
    mkdirSync(path.join(root, "app/controllers"), { recursive: true });
    const fileUri = pathToFileURL(
      path.join(root, "app/controllers/users_controller.rb")
    ).href;

    const code = [
      "# frozen_string_literal: true",
      "binding.pry",
      'puts "starting"',
      "data = YAML.load(raw)",
      "render json: { user: }, status: 422",
      "",
    ].join("\n");

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(root).href]);

    const diags = await manager.validateDocument(fileUri, code, 3);
    expect(diags.map((d) => d.code)).toEqual([
      "Lint/Debugger",
      "Rails/Output",
      "Security/YAMLLoad",
      "Rails/HttpStatus",
      "SyntaxCompat/HashValueOmission",
    ]);

    // QuickFix at line 3 only (YAML.load -> unsafe fix + Disable-line action)
    const quickFixes = manager.getCodeActions(
      fileUri,
      { start: { line: 3, character: 7 }, end: { line: 3, character: 16 } },
      [CodeActionKind.QuickFix]
    );
    expect(quickFixes).toHaveLength(2);
    expect(quickFixes[0]?.title).toBe(
      "PrismCop: Fix Security/YAMLLoad (unsafe)"
    );
    expect(quickFixes[0]?.isPreferred).toBe(false);
    expect(quickFixes[1]?.title).toBe(
      "Disable Security/YAMLLoad for this line"
    );

    // Default SourceFixAll includes ONLY the 2 safe fixes (Lint/Debugger + SyntaxCompat/HashValueOmission)
    const safeFixAll = manager.getCodeActions(
      fileUri,
      { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      [CodeActionKind.SourceFixAll]
    );
    expect(safeFixAll).toHaveLength(1);
    const safeDocEdit = safeFixAll[0]?.edit
      ?.documentChanges?.[0] as TextDocumentEdit;
    expect(safeDocEdit.textDocument).toEqual({ uri: fileUri, version: 3 });
    expect(safeDocEdit.edits).toHaveLength(2);

    // Enabling fixAllIncludeUnsafe includes all 5 fixes
    manager.updateSettings({ fixAllIncludeUnsafe: true });
    await manager.validateDocument(fileUri, code, 4);
    const allFixAll = manager.getCodeActions(
      fileUri,
      { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      [CodeActionKind.SourceFixAll]
    );
    const allDocEdit = allFixAll[0]?.edit
      ?.documentChanges?.[0] as TextDocumentEdit;
    expect(allDocEdit.textDocument).toEqual({ uri: fileUri, version: 4 });
    expect(allDocEdit.edits).toHaveLength(5);
  });

  it("safely filters out overlapping edits when building SourceFixAll", () => {
    const source = "foo_bar_baz";
    const mapper = new SourceMapper(source);
    const store = new FixerStore();
    const uri = "file:///test.rb";

    store.set(uri, 1, mapper, [
      {
        code: "Rule/A",
        message: "A",
        severity: DiagnosticSeverity.Warning,
        startOffset: 0,
        length: 7,
        fix: { startOffset: 0, endOffset: 7, newText: "AAA", safe: true },
      },
      {
        code: "Rule/B",
        message: "B overlaps A",
        severity: DiagnosticSeverity.Warning,
        startOffset: 4,
        length: 7,
        fix: { startOffset: 4, endOffset: 11, newText: "BBB", safe: true },
      },
      {
        code: "Rule/C",
        message: "C does not overlap A",
        severity: DiagnosticSeverity.Warning,
        startOffset: 8,
        length: 3,
        fix: { startOffset: 8, endOffset: 11, newText: "CCC", safe: true },
      },
    ]);

    const actions = store.buildCodeActions(uri, {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 11 },
    });
    const fixAll = actions.find((a) => a.kind === CodeActionKind.SourceFixAll);
    const docEdit = fixAll?.edit?.documentChanges?.[0] as TextDocumentEdit;
    expect(docEdit.edits).toHaveLength(2);

    const applied = applyFixes(source, [
      { startOffset: 0, endOffset: 7, newText: "AAA", safe: true },
      { startOffset: 4, endOffset: 11, newText: "BBB", safe: true },
      { startOffset: 8, endOffset: 11, newText: "CCC", safe: true },
    ]);
    expect(applied).toBe("AAA_CCC");
  });

  it("provides `Disable <Cop/Name> for this line` quick-fix, merges into existing comments, and skips Lint/Syntax (Phase 2)", async () => {
    const root = createTempDir("prismcop-disable-line-");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const fileUri = pathToFileURL(path.join(root, "app/models/item.rb")).href;

    const code = [
      "# frozen_string_literal: true",
      "eval(raw)",
      'puts "hi" # rubocop:disable Lint/Debugger',
      "def unclosed",
      "  samples",
    ].join("\n");

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(root).href]);
    await manager.validateDocument(fileUri, code, 1);

    // Line 1 (`eval(raw)` has no auto-fix, but gets `Disable Security/Eval for this line`)
    const line1Actions = manager.getCodeActions(
      fileUri,
      { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
      [CodeActionKind.QuickFix]
    );
    const disableEval = line1Actions.find(
      (a) => a.title === "Disable Security/Eval for this line"
    );
    expect(disableEval).toBeDefined();
    const evalEdit = (
      disableEval!.edit!.documentChanges![0] as TextDocumentEdit
    ).edits[0]!;
    expect(evalEdit.range.start).toEqual({ line: 1, character: 9 });
    expect(evalEdit.newText).toBe(" # rubocop:disable Security/Eval");

    // Line 2 (`puts "hi" # rubocop:disable Lint/Debugger`) merges `, Rails/Output` into existing disable comment
    const line2Actions = manager.getCodeActions(
      fileUri,
      { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } },
      [CodeActionKind.QuickFix]
    );
    const disableOutput = line2Actions.find(
      (a) => a.title === "Disable Rails/Output for this line"
    );
    expect(disableOutput).toBeDefined();
    const outputEdit = (
      disableOutput!.edit!.documentChanges![0] as TextDocumentEdit
    ).edits[0]!;
    expect(outputEdit.newText).toBe(", Rails/Output");

    // Line 3..4 (`Lint/Syntax`) must NEVER offer a Disable-line action
    const syntaxActions = manager.getCodeActions(
      fileUri,
      { start: { line: 3, character: 0 }, end: { line: 4, character: 9 } },
      [CodeActionKind.QuickFix]
    );
    expect(
      syntaxActions.some((a) => a.title.includes("Lint/Syntax"))
    ).toBe(false);
  });
});
