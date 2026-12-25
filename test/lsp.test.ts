import {
  existsSync,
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
  type Connection,
  type DefinitionParams,
  type Diagnostic,
  DiagnosticSeverity,
  type Hover,
  type HoverParams,
  type InitializeParams,
  type InitializeResult,
  type Location,
  type LocationLink,
  type PrepareRenameParams,
  type Range,
  type ReferenceParams,
  type RenameParams,
  TextDocumentEdit,
  type TextDocuments,
  type WorkspaceEdit,
  type WorkspaceSymbol,
  type WorkspaceSymbolParams,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { applyFixes, FixerStore } from "../server/src/fixer.js";
import { getIndexSnapshotPath } from "../server/src/navigation/diskCache.js";
import { SourceMapper } from "../server/src/parser.js";
import { registerServerHandlers } from "../server/src/server.js";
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

  it("handles end-to-end LSP textDocument/definition, textDocument/hover, workspace/symbol, and prismcop/rebuildIndex (v0.3.2)", async () => {
    process.env["PRISMCOP_TEST_NO_AUTOSTART"] = "1";
    const root = createTempDir("prismcop-lsp-nav-");
    writeFileSync(path.join(root, ".ruby-version"), "3.3.0\n", "utf8");
    mkdirSync(path.join(root, "app/services"), { recursive: true });

    const serviceAbs = path.join(root, "app/services/order_sync_service.rb");
    const callerAbs = path.join(root, "app/services/runner.rb");
    writeFileSync(
      serviceAbs,
      [
        "# Syncs orders cleanly.",
        "class OrderSyncService",
        "  # Execute sync.",
        "  def self.call(order_id)",
        "    order_id",
        "  end",
        "end",
        "",
      ].join("\n"),
      "utf8"
    );
    const callerText = "OrderSyncService.call(42)\n";
    writeFileSync(callerAbs, callerText, "utf8");

    const folderUri = pathToFileURL(root).href;
    const callerUri = pathToFileURL(callerAbs).href;
    const serviceUri = pathToFileURL(serviceAbs).href;

    const openDocs = new Map<string, TextDocument>();
    const openListeners: Array<(e: { document: TextDocument }) => void> = [];
    let initHandler: ((p: InitializeParams) => InitializeResult) | undefined;
    let initializedHandler: (() => Promise<void> | void) | undefined;
    let definitionHandler:
      | ((p: DefinitionParams) => Promise<LocationLink[] | null>)
      | undefined;
    let hoverHandler: ((p: HoverParams) => Promise<Hover | null>) | undefined;
    let referencesHandler:
      | ((p: ReferenceParams) => Promise<Location[]>)
      | undefined;
    let prepareRenameHandler:
      | ((p: PrepareRenameParams) => Promise<{ range: Range; placeholder: string } | null>)
      | undefined;
    let renameHandler:
      | ((p: RenameParams) => Promise<WorkspaceEdit | null>)
      | undefined;
    let wsSymbolHandler:
      | ((p: WorkspaceSymbolParams) => Promise<WorkspaceSymbol[]>)
      | undefined;
    const customRequests = new Map<string, () => Promise<unknown>>();

    const mockDocuments = {
      get: (uri: string) => openDocs.get(uri),
      all: () => [...openDocs.values()],
      onDidOpen: (cb: (e: { document: TextDocument }) => void) => {
        openListeners.push(cb);
      },
      onDidChangeContent: () => {},
      onDidClose: () => {},
    } as unknown as TextDocuments<TextDocument>;

    const mockConnection = {
      onInitialize: (cb: (p: InitializeParams) => InitializeResult) => {
        initHandler = cb;
      },
      onInitialized: (cb: () => Promise<void> | void) => {
        initializedHandler = cb;
      },
      onDidChangeConfiguration: () => {},
      onDidChangeWatchedFiles: () => {},
      onCodeAction: () => {},
      onDocumentSymbol: () => {},
      onDefinition: (
        cb: (p: DefinitionParams) => Promise<LocationLink[] | null>
      ) => {
        definitionHandler = cb;
      },
      onHover: (cb: (p: HoverParams) => Promise<Hover | null>) => {
        hoverHandler = cb;
      },
      onReferences: (cb: (p: ReferenceParams) => Promise<Location[]>) => {
        referencesHandler = cb;
      },
      onPrepareRename: (
        cb: (
          p: PrepareRenameParams
        ) => Promise<{ range: Range; placeholder: string } | null>
      ) => {
        prepareRenameHandler = cb;
      },
      onRenameRequest: (
        cb: (p: RenameParams) => Promise<WorkspaceEdit | null>
      ) => {
        renameHandler = cb;
      },
      onWorkspaceSymbol: (
        cb: (p: WorkspaceSymbolParams) => Promise<WorkspaceSymbol[]>
      ) => {
        wsSymbolHandler = cb;
      },
      onRequest: (method: string, cb: () => Promise<unknown>) => {
        customRequests.set(method, cb);
      },
      onShutdown: () => {},
      sendDiagnostics: () => {},
      window: { showErrorMessage: () => {}, showWarningMessage: () => {} },
      console: { error: () => {} },
      workspace: {
        onDidChangeWorkspaceFolders: () => {},
        getWorkspaceFolders: async () => [],
        getConfiguration: async () => ({}),
      },
    } as unknown as Connection;

    const storageDir = createTempDir("prismcop-lsp-storage-");
    const { workspaceManager, dispose } = registerServerHandlers(
      mockConnection,
      mockDocuments,
      {
        debounceMs: 0,
      }
    );

    const initResult = initHandler!({
      processId: null,
      rootUri: folderUri,
      initializationOptions: { storagePath: storageDir },
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
      },
      workspaceFolders: [{ uri: folderUri, name: "repo" }],
    });
    expect(initResult.capabilities.definitionProvider).toBe(true);
    expect(initResult.capabilities.hoverProvider).toBe(true);
    expect(initResult.capabilities.referencesProvider).toBe(true);
    expect(initResult.capabilities.renameProvider).toEqual({
      prepareProvider: true,
    });
    expect(initResult.capabilities.workspaceSymbolProvider).toBe(true);
    expect(workspaceManager.getSymbolIndexManager().getStoragePath()).toBe(
      storageDir
    );

    await initializedHandler!();

    const doc = TextDocument.create(callerUri, "ruby", 1, callerText);
    openDocs.set(callerUri, doc);
    for (const l of openListeners) l({ document: doc });

    // textDocument/definition on `call` (line 0, char 18)
    const defs = await definitionHandler!({
      textDocument: { uri: callerUri },
      position: { line: 0, character: 18 },
    });
    expect(defs).toHaveLength(1);
    expect(defs![0]!.targetUri).toBe(serviceUri);
    expect(defs![0]!.targetRange.start.line).toBe(3);

    // textDocument/hover on `call` (lazy disk read)
    const hover = await hoverHandler!({
      textDocument: { uri: callerUri },
      position: { line: 0, character: 18 },
    });
    expect(hover).not.toBeNull();
    const hoverMd = (hover!.contents as { value: string }).value;
    expect(hoverMd).toContain("def self.call(order_id)");
    expect(hoverMd).toContain("Execute sync.");
    expect(hoverMd).toContain(`${serviceUri}#L4`);

    // Hover reads live doc comment when target file is open in TextDocuments with unsaved edit
    const dirtyServiceDoc = TextDocument.create(
      serviceUri,
      "ruby",
      2,
      [
        "# Sync orders.",
        "class OrderSyncService",
        "  # Live unsaved hover doc.",
        "  def self.call(order_id)",
        "    order_id",
        "  end",
        "end",
        "",
      ].join("\n")
    );
    openDocs.set(serviceUri, dirtyServiceDoc);
    const liveHover = await hoverHandler!({
      textDocument: { uri: callerUri },
      position: { line: 0, character: 18 },
    });
    const liveHoverMd = (liveHover!.contents as { value: string }).value;
    expect(liveHoverMd).toContain("Live unsaved hover doc.");
    expect(liveHoverMd).toContain("· *PrismCop*");
    openDocs.delete(serviceUri);

    // Disk snapshot persists cleanly under globalStorageUri/index/<hash>.json
    await workspaceManager.getSymbolIndexManager().flushDiskCache(root);
    const snapshotPath = getIndexSnapshotPath(storageDir, root);
    expect(existsSync(snapshotPath)).toBe(true);

    // workspace/symbol
    const symbols = await wsSymbolHandler!({ query: "OrderSync" });
    expect(symbols.some((s) => s.name === "OrderSyncService")).toBe(true);

    // textDocument/references on `OrderSyncService` (line 0, char 4) -> declaration + caller usage
    const refs = await referencesHandler!({
      textDocument: { uri: callerUri },
      position: { line: 0, character: 4 },
      context: { includeDeclaration: true },
    });
    expect(refs).toHaveLength(2);
    expect(refs.some((r) => r.uri === serviceUri)).toBe(true);
    expect(refs.some((r) => r.uri === callerUri)).toBe(true);

    // textDocument/prepareRename & textDocument/rename on unambiguous `OrderSyncService`
    const prep = await prepareRenameHandler!({
      textDocument: { uri: callerUri },
      position: { line: 0, character: 4 },
    });
    expect(prep?.placeholder).toBe("OrderSyncService");

    const edit = await renameHandler!({
      textDocument: { uri: callerUri },
      position: { line: 0, character: 4 },
      newName: "FulfillmentSyncService",
    });
    expect(edit?.changes?.[serviceUri]).toHaveLength(1);
    expect(edit?.changes?.[callerUri]).toHaveLength(1);
    expect(edit?.changes?.[callerUri]![0]!.newText).toBe(
      "FulfillmentSyncService"
    );

    // prismcop/rebuildIndex custom request clears disk cache and rebuilds
    const rebuildHandler = customRequests.get("prismcop/rebuildIndex");
    expect(rebuildHandler).toBeDefined();
    const stats = (await rebuildHandler!()) as {
      projectsIndexed: number;
      filesIndexed: number;
    };
    expect(stats.projectsIndexed).toBeGreaterThanOrEqual(1);
    expect(stats.filesIndexed).toBeGreaterThanOrEqual(2);
    await workspaceManager.getSymbolIndexManager().flushDiskCache(root);
    expect(existsSync(snapshotPath)).toBe(true);

    dispose();
  });

  it("handles end-to-end LSP route helper Definition/Hover/References and ActiveSupport::Concern method jumps (v0.3.5)", async () => {
    process.env["PRISMCOP_TEST_NO_AUTOSTART"] = "1";
    const root = createTempDir("prismcop-lsp-v035-");
    writeFileSync(path.join(root, "Gemfile"), 'gem "rails", "~> 7.1"\n', "utf8");
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(path.join(root, "app/controllers"), { recursive: true });
    mkdirSync(path.join(root, "app/models/concerns"), { recursive: true });

    const routesAbs = path.join(root, "config/routes.rb");
    const ctrlAbs = path.join(root, "app/controllers/orders_controller.rb");
    const concernAbs = path.join(root, "app/models/concerns/exportable.rb");
    const modelAbs = path.join(root, "app/models/order.rb");

    writeFileSync(
      routesAbs,
      [
        "Rails.application.routes.draw do",
        "  resources :orders, only: [:index, :show]",
        "end",
        "",
      ].join("\n"),
      "utf8"
    );
    writeFileSync(
      concernAbs,
      [
        "module Exportable",
        "  extend ActiveSupport::Concern",
        "  class_methods do",
        "    # Exports all records.",
        "    def export_csv",
        "      []",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "utf8"
    );
    writeFileSync(
      modelAbs,
      ["class Order < ApplicationRecord", "  include Exportable", "end", ""].join(
        "\n"
      ),
      "utf8"
    );
    const ctrlText = [
      "class OrdersController < ApplicationController",
      "  def index",
      "    Order.export_csv",
      "    redirect_to orders_path",
      "  end",
      "end",
      "",
    ].join("\n");
    writeFileSync(ctrlAbs, ctrlText, "utf8");

    const folderUri = pathToFileURL(root).href;
    const routesUri = pathToFileURL(routesAbs).href;
    const ctrlUri = pathToFileURL(ctrlAbs).href;
    const concernUri = pathToFileURL(concernAbs).href;

    const openDocs = new Map<string, TextDocument>();
    const openListeners: Array<(e: { document: TextDocument }) => void> = [];
    let initHandler: ((p: InitializeParams) => InitializeResult) | undefined;
    let initializedHandler: (() => Promise<void> | void) | undefined;
    let definitionHandler:
      | ((p: DefinitionParams) => Promise<LocationLink[] | null>)
      | undefined;
    let hoverHandler: ((p: HoverParams) => Promise<Hover | null>) | undefined;
    let referencesHandler:
      | ((p: ReferenceParams) => Promise<Location[]>)
      | undefined;

    const mockDocuments = {
      get: (uri: string) => openDocs.get(uri),
      all: () => [...openDocs.values()],
      onDidOpen: (cb: (e: { document: TextDocument }) => void) => {
        openListeners.push(cb);
      },
      onDidChangeContent: () => {},
      onDidClose: () => {},
    } as unknown as TextDocuments<TextDocument>;

    const mockConnection = {
      onInitialize: (cb: (p: InitializeParams) => InitializeResult) => {
        initHandler = cb;
      },
      onInitialized: (cb: () => Promise<void> | void) => {
        initializedHandler = cb;
      },
      onDidChangeConfiguration: () => {},
      onDidChangeWatchedFiles: () => {},
      onCodeAction: () => {},
      onDocumentSymbol: () => {},
      onDefinition: (
        cb: (p: DefinitionParams) => Promise<LocationLink[] | null>
      ) => {
        definitionHandler = cb;
      },
      onHover: (cb: (p: HoverParams) => Promise<Hover | null>) => {
        hoverHandler = cb;
      },
      onReferences: (cb: (p: ReferenceParams) => Promise<Location[]>) => {
        referencesHandler = cb;
      },
      onPrepareRename: () => {},
      onRenameRequest: () => {},
      onWorkspaceSymbol: () => {},
      onRequest: () => {},
      onShutdown: () => {},
      sendDiagnostics: () => {},
      window: { showErrorMessage: () => {}, showWarningMessage: () => {} },
      console: { error: () => {} },
      workspace: {
        onDidChangeWorkspaceFolders: () => {},
        getWorkspaceFolders: async () => [],
        getConfiguration: async () => ({}),
      },
    } as unknown as Connection;

    const { dispose } = registerServerHandlers(mockConnection, mockDocuments, {
      debounceMs: 0,
    });
    initHandler!({
      processId: null,
      rootUri: folderUri,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
      },
      workspaceFolders: [{ uri: folderUri, name: "rails-app" }],
    });
    await initializedHandler!();

    const doc = TextDocument.create(ctrlUri, "ruby", 1, ctrlText);
    openDocs.set(ctrlUri, doc);
    for (const l of openListeners) l({ document: doc });

    // 1. Concern `class_methods` Definition (`Order.export_csv` line 2, char 12)
    const concernDefs = await definitionHandler!({
      textDocument: { uri: ctrlUri },
      position: { line: 2, character: 12 },
    });
    expect(concernDefs).toHaveLength(1);
    expect(concernDefs![0]!.targetUri).toBe(concernUri);
    expect(concernDefs![0]!.targetRange.start.line).toBe(4);

    // 2. Route helper Definition (`orders_path` line 3, char 18)
    const routeDefs = await definitionHandler!({
      textDocument: { uri: ctrlUri },
      position: { line: 3, character: 18 },
    });
    expect(routeDefs).toHaveLength(1);
    expect(routeDefs![0]!.targetUri).toBe(routesUri);
    expect(routeDefs![0]!.targetRange.start.line).toBe(1);

    // 3. Route helper Hover (`orders_path` shows GET /orders + clickable OrdersController#index + *PrismCop*)
    const routeHover = await hoverHandler!({
      textDocument: { uri: ctrlUri },
      position: { line: 3, character: 18 },
    });
    const routeHoverMd = (routeHover!.contents as { value: string }).value;
    expect(routeHoverMd).toContain("orders_path # => GET /orders");
    expect(routeHoverMd).toContain("OrdersController#index");
    expect(routeHoverMd).toContain("· *PrismCop*");

    // 4. Route helper References (`orders_path` finds caller + routes declaration)
    const routeRefs = await referencesHandler!({
      textDocument: { uri: ctrlUri },
      position: { line: 3, character: 18 },
      context: { includeDeclaration: true },
    });
    expect(routeRefs.some((r) => r.uri === ctrlUri)).toBe(true);
    expect(routeRefs.some((r) => r.uri === routesUri)).toBe(true);

    dispose();
  });

  it("advertises RefactorRewrite, returns Toggle { ... } <-> do ... end via textDocument/codeAction, and executes prismcop/generateTodo end-to-end (v0.3.6)", async () => {
    const root = createTempDir("prismcop-v036-lsp-");
    const appDir = path.join(root, "app/models");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      path.join(root, ".prismcop.yml"),
      "Style/FrozenStringLiteralComment:\n  Enabled: false\nStyle/Documentation:\n  Enabled: false\n",
      "utf8"
    );
    const filePath = path.join(appDir, "order.rb");
    const code = [
      "class Order",
      "  def process(items)",
      "    binding.pry",
      "    items.map { |x| x * 2 }",
      "  end",
      "end",
      "",
    ].join("\n");
    writeFileSync(filePath, code, "utf8");

    const folderUri = pathToFileURL(root).href;
    const fileUri = pathToFileURL(filePath).href;

    let initHandler: ((p: InitializeParams) => InitializeResult) | undefined;
    let initializedHandler: (() => Promise<void> | void) | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let codeActionHandler: ((p: any) => Promise<any[]>) | undefined;
    const customRequests = new Map<
      string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (params?: any) => Promise<any>
    >();
    const publishedDiagnostics = new Map<string, Diagnostic[]>();

    const openDocs = new Map<string, TextDocument>();
    const openListeners: Array<(e: { document: TextDocument }) => void> = [];
    const mockDocuments = {
      get: (uri: string) => openDocs.get(uri),
      all: () => [...openDocs.values()],
      onDidOpen: (cb: (e: { document: TextDocument }) => void) => {
        openListeners.push(cb);
      },
      onDidChangeContent: () => {},
      onDidClose: () => {},
    } as unknown as TextDocuments<TextDocument>;

    const mockConnection = {
      onInitialize: (cb: (p: InitializeParams) => InitializeResult) => {
        initHandler = cb;
      },
      onInitialized: (cb: () => Promise<void> | void) => {
        initializedHandler = cb;
      },
      onDidChangeConfiguration: () => {},
      onDidChangeWatchedFiles: () => {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onCodeAction: (cb: (p: any) => Promise<any[]>) => {
        codeActionHandler = cb;
      },
      onDocumentSymbol: () => {},
      onDefinition: () => {},
      onHover: () => {},
      onReferences: () => {},
      onPrepareRename: () => {},
      onRenameRequest: () => {},
      onWorkspaceSymbol: () => {},
      onRequest: (
        method: string,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        cb: (params?: any) => Promise<any>
      ) => {
        customRequests.set(method, cb);
      },
      onShutdown: () => {},
      sendDiagnostics: (p: { uri: string; diagnostics: Diagnostic[] }) => {
        publishedDiagnostics.set(p.uri, p.diagnostics);
      },
      window: { showErrorMessage: () => {}, showWarningMessage: () => {} },
      console: { error: () => {} },
      workspace: {
        onDidChangeWorkspaceFolders: () => {},
        getWorkspaceFolders: async () => [],
        getConfiguration: async () => ({}),
      },
    } as unknown as Connection;

    const { dispose } = registerServerHandlers(mockConnection, mockDocuments, {
      debounceMs: 0,
    });
    const initResult = initHandler!({
      processId: null,
      rootUri: folderUri,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
      },
      workspaceFolders: [{ uri: folderUri, name: "app" }],
    });

    // Advertises CodeActionKind.RefactorRewrite alongside QuickFix and SourceFixAll
    const provider = initResult.capabilities.codeActionProvider as {
      codeActionKinds?: CodeActionKind[];
    };
    expect(provider.codeActionKinds).toContain(CodeActionKind.QuickFix);
    expect(provider.codeActionKinds).toContain(CodeActionKind.SourceFixAll);
    expect(provider.codeActionKinds).toContain(CodeActionKind.RefactorRewrite);

    await initializedHandler!();

    const doc = TextDocument.create(fileUri, "ruby", 1, code);
    openDocs.set(fileUri, doc);
    for (const l of openListeners) l({ document: doc });
    await new Promise((r) => setTimeout(r, 40));

    // 1. RefactorRewrite codeAction on `{ |x| x * 2 }` opener (line 3, char 14)
    const refactorActions = await codeActionHandler!({
      textDocument: { uri: fileUri },
      range: {
        start: { line: 3, character: 14 },
        end: { line: 3, character: 15 },
      },
      context: { diagnostics: [], only: [CodeActionKind.RefactorRewrite] },
    });
    expect(refactorActions).toHaveLength(1);
    expect(refactorActions[0].title).toBe(
      "Convert `{ ... }` block to `do ... end`"
    );
    expect(refactorActions[0].kind).toBe(CodeActionKind.RefactorRewrite);
    const edit = refactorActions[0].edit.changes[fileUri][0];
    expect(edit.newText).toBe("do |x|\n      x * 2\n    end");

    // 2. QuickFix-only request skips refactor computation
    const quickFixOnly = await codeActionHandler!({
      textDocument: { uri: fileUri },
      range: {
        start: { line: 3, character: 14 },
        end: { line: 3, character: 15 },
      },
      context: { diagnostics: [], only: [CodeActionKind.QuickFix] },
    });
    expect(
      quickFixOnly.some((a) => a.kind === CodeActionKind.RefactorRewrite)
    ).toBe(false);

    // 3. `prismcop/generateTodo` baselines `Lint/Debugger` and reloads open diagnostics to 0
    expect(
      (publishedDiagnostics.get(fileUri) ?? []).some(
        (d) => d.code === "Lint/Debugger"
      )
    ).toBe(true);
    const generateHandler = customRequests.get("prismcop/generateTodo");
    expect(generateHandler).toBeDefined();
    const todoResult = await generateHandler!({ uri: fileUri });
    expect(todoResult.offenseCount).toBeGreaterThanOrEqual(1);
    expect(todoResult.copCount).toBeGreaterThanOrEqual(1);

    await new Promise((r) => setTimeout(r, 40));
    expect(publishedDiagnostics.get(fileUri)).toEqual([]);

    dispose();
  });

  it("handles prismcop/effectiveConfig and returns RefactorRewrite actions for guard clauses & flip if/unless with stale-AST safety (v0.3.7)", async () => {
    const root = createTempDir("prismcop-v037-lsp-");
    const appDir = path.join(root, "app/models");
    const cfgDir = path.join(root, "config");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });

    writeFileSync(
      path.join(root, ".prismcop_todo.yml"),
      "Style/Documentation:\n  Enabled: false\n",
      "utf8"
    );
    writeFileSync(
      path.join(cfgDir, "rubocop.yml"),
      [
        "inherit_from:",
        "  - ../.prismcop_todo.yml",
        "AllCops:",
        "  TargetRubyVersion: '3.10'",
        "  TargetRailsVersion: '7.10'",
        "",
      ].join("\n"),
      "utf8"
    );

    const filePath = path.join(appDir, "item.rb");
    const v1Code = [
      "class Item < ApplicationRecord",
      "  def check(ready)",
      "    if !ready",
      "      return",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    writeFileSync(filePath, v1Code, "utf8");

    const folderUri = pathToFileURL(root).href;
    const fileUri = pathToFileURL(filePath).href;

    let initHandler: ((p: InitializeParams) => InitializeResult) | undefined;
    let initializedHandler: (() => Promise<void> | void) | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let codeActionHandler: ((p: any) => Promise<any[]>) | undefined;
    const customRequests = new Map<
      string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (params?: any) => Promise<any>
    >();

    const openDocs = new Map<string, TextDocument>();
    const openListeners: Array<(e: { document: TextDocument }) => void> = [];
    const mockDocuments = {
      get: (uri: string) => openDocs.get(uri),
      all: () => [...openDocs.values()],
      onDidOpen: (cb: (e: { document: TextDocument }) => void) => {
        openListeners.push(cb);
      },
      onDidChangeContent: () => {},
      onDidClose: () => {},
    } as unknown as TextDocuments<TextDocument>;

    const mockConnection = {
      onInitialize: (cb: (p: InitializeParams) => InitializeResult) => {
        initHandler = cb;
      },
      onInitialized: (cb: () => Promise<void> | void) => {
        initializedHandler = cb;
      },
      onDidChangeConfiguration: () => {},
      onDidChangeWatchedFiles: () => {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onCodeAction: (cb: (p: any) => Promise<any[]>) => {
        codeActionHandler = cb;
      },
      onDocumentSymbol: () => {},
      onDefinition: () => {},
      onHover: () => {},
      onReferences: () => {},
      onPrepareRename: () => {},
      onRenameRequest: () => {},
      onWorkspaceSymbol: () => {},
      onRequest: (
        method: string,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        cb: (params?: any) => Promise<any>
      ) => {
        customRequests.set(method, cb);
      },
      onShutdown: () => {},
      sendDiagnostics: () => {},
      window: { showErrorMessage: () => {}, showWarningMessage: () => {} },
      console: { error: () => {} },
      workspace: {
        onDidChangeWorkspaceFolders: () => {},
        getWorkspaceFolders: async () => [],
        getConfiguration: async () => ({
          configPath: "config/rubocop.yml",
        }),
      },
    } as unknown as Connection;

    const { dispose } = registerServerHandlers(mockConnection, mockDocuments, {
      debounceMs: 0,
    });
    initHandler!({
      processId: null,
      rootUri: folderUri,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
      },
      workspaceFolders: [{ uri: folderUri, name: "v037-app" }],
    });
    await initializedHandler!();

    const docV1 = TextDocument.create(fileUri, "ruby", 1, v1Code);
    openDocs.set(fileUri, docV1);
    for (const l of openListeners) l({ document: docV1 });
    await new Promise((r) => setTimeout(r, 40));

    // 1. Both toggleGuardClause and flipIfUnless appear on `if !ready` (line 2, char 4)
    const actionsV1 = await codeActionHandler!({
      textDocument: { uri: fileUri },
      range: {
        start: { line: 2, character: 4 },
        end: { line: 2, character: 6 },
      },
      context: { diagnostics: [], only: [CodeActionKind.RefactorRewrite] },
    });
    const titlesV1 = actionsV1.map((a) => a.title);
    expect(titlesV1).toContain("Convert to modifier `if`");
    expect(titlesV1).toContain("Flip `if` to `unless`");

    // 2. Stale-AST guard: update openDocs to version 2 with `unless ready` without firing change event
    const v2Code = [
      "class Item < ApplicationRecord",
      "  def check(ready)",
      "    unless ready",
      "      return",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    openDocs.set(fileUri, TextDocument.create(fileUri, "ruby", 2, v2Code));
    const actionsV2 = await codeActionHandler!({
      textDocument: { uri: fileUri },
      range: {
        start: { line: 2, character: 4 },
        end: { line: 2, character: 10 },
      },
      context: { diagnostics: [], only: [CodeActionKind.RefactorRewrite] },
    });
    const titlesV2 = actionsV2.map((a) => a.title);
    expect(titlesV2).toContain("Convert to modifier `unless`");
    expect(titlesV2).toContain("Flip `unless` to `if`");
    expect(titlesV2).not.toContain("Flip `if` to `unless`");

    // 3. `prismcop/effectiveConfig` reports double-digit versions, config chain, source labels, and index stats
    const cfgHandler = customRequests.get("prismcop/effectiveConfig");
    expect(cfgHandler).toBeDefined();
    const report = await cfgHandler!({ uri: fileUri });
    expect(report.prismcopVersion).toBe("0.3.7");
    expect(report.targetRubyVersion).toBe("3.10");
    expect(report.targetRubyVersionSource).toContain("config/rubocop.yml");
    expect(report.targetRailsVersion).toBe("7.10");
    expect(report.targetRailsVersionSource).toContain("config/rubocop.yml");
    expect(report.loadedConfigFiles).toContain("config/rubocop.yml");
    expect(report.loadedConfigFiles).toContain("../.prismcop_todo.yml");
    expect(report.totalCopCount).toBe(73);
    expect(report.indexStats.schemaVersion).toBe(3);
    expect(report.formatted).toContain("PrismCop Effective Config (v0.3.7)");
    expect(report.formatted).toContain("3.10");
    expect(report.formatted).toContain("7.10");

    dispose();
  });
});
