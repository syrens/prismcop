process.env["PRISMCOP_TEST_NO_AUTOSTART"] = "1";

import { loadPrism } from "@ruby/prism";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodeActionKind,
  type CodeActionParams,
  type Connection,
  type DidChangeConfigurationParams,
  type DidChangeWatchedFilesParams,
  type InitializeParams,
  type PublishDiagnosticsParams,
  TextDocumentEdit,
  type TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getPrismParser, setPrismLoaderForTests } from "../server/src/parser.js";
import { registerServerHandlers } from "../server/src/server.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setPrismLoaderForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createServerTestHarness(
  scopedSettings: Record<string, Record<string, unknown>> = {}
) {
  const openDocs = new Map<string, TextDocument>();
  const openListeners: Array<(e: { document: TextDocument }) => void> = [];
  const changeListeners: Array<(e: { document: TextDocument }) => void> = [];
  const closeListeners: Array<(e: { document: TextDocument }) => void> = [];

  const publishedDiagnostics: PublishDiagnosticsParams[] = [];
  const errorMessages: string[] = [];
  const warningMessages: string[] = [];
  const consoleErrors: string[] = [];

  let initHandler: ((p: InitializeParams) => unknown) | undefined;
  let initializedHandler: (() => Promise<void> | void) | undefined;
  let codeActionHandler: ((p: CodeActionParams) => Promise<unknown>) | undefined;
  let configChangeHandler:
    | ((p: DidChangeConfigurationParams) => Promise<void> | void)
    | undefined;
  let watchedFilesHandler:
    | ((p: DidChangeWatchedFilesParams) => void)
    | undefined;
  let shutdownHandler: (() => void) | undefined;

  const mockDocuments = {
    get: (uri: string) => openDocs.get(uri),
    all: () => [...openDocs.values()],
    onDidOpen: (cb: (e: { document: TextDocument }) => void) => {
      openListeners.push(cb);
    },
    onDidChangeContent: (cb: (e: { document: TextDocument }) => void) => {
      changeListeners.push(cb);
    },
    onDidClose: (cb: (e: { document: TextDocument }) => void) => {
      closeListeners.push(cb);
    },
  } as unknown as TextDocuments<TextDocument>;

  const mockConnection = {
    onInitialize: (cb: (p: InitializeParams) => unknown) => {
      initHandler = cb;
    },
    onInitialized: (cb: () => Promise<void> | void) => {
      initializedHandler = cb;
    },
    onDidChangeConfiguration: (
      cb: (p: DidChangeConfigurationParams) => Promise<void> | void
    ) => {
      configChangeHandler = cb;
    },
    onDidChangeWatchedFiles: (cb: (p: DidChangeWatchedFilesParams) => void) => {
      watchedFilesHandler = cb;
    },
    onCodeAction: (cb: (p: CodeActionParams) => Promise<unknown>) => {
      codeActionHandler = cb;
    },
    onDocumentSymbol: () => {},
    onShutdown: (cb: () => void) => {
      shutdownHandler = cb;
    },
    sendDiagnostics: (params: PublishDiagnosticsParams) => {
      publishedDiagnostics.push(params);
    },
    window: {
      showErrorMessage: (msg: string) => {
        errorMessages.push(msg);
      },
      showWarningMessage: (msg: string) => {
        warningMessages.push(msg);
      },
    },
    console: {
      error: (msg: string) => {
        consoleErrors.push(msg);
      },
    },
    workspace: {
      onDidChangeWorkspaceFolders: () => {},
      getWorkspaceFolders: async () => [],
      getConfiguration: async (arg: string | { scopeUri?: string }) => {
        if (typeof arg === "object" && arg.scopeUri) {
          return scopedSettings[arg.scopeUri] ?? {};
        }
        return scopedSettings["*"] ?? {};
      },
    },
  } as unknown as Connection;

  const { workspaceManager, dispose } = registerServerHandlers(
    mockConnection,
    mockDocuments,
    { debounceMs: 25 }
  );

  return {
    workspaceManager,
    dispose,
    publishedDiagnostics,
    errorMessages,
    warningMessages,
    consoleErrors,
    initialize: async (folderUris: string[]) => {
      initHandler?.({
        processId: null,
        rootUri: folderUris[0] ?? null,
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true },
        },
        workspaceFolders: folderUris.map((u, i) => ({
          uri: u,
          name: `ws-${i}`,
        })),
      });
      await initializedHandler?.();
    },
    openDoc: (uri: string, version: number, text: string) => {
      const doc = TextDocument.create(uri, "ruby", version, text);
      openDocs.set(uri, doc);
      for (const l of openListeners) l({ document: doc });
      return doc;
    },
    updateDoc: (uri: string, version: number, text: string) => {
      const doc = TextDocument.create(uri, "ruby", version, text);
      openDocs.set(uri, doc);
      for (const l of changeListeners) l({ document: doc });
      return doc;
    },
    closeDoc: (uri: string) => {
      const doc =
        openDocs.get(uri) ?? TextDocument.create(uri, "ruby", 1, "");
      openDocs.delete(uri);
      for (const l of closeListeners) l({ document: doc });
    },
    requestCodeActions: async (
      uri: string,
      line: number,
      only?: CodeActionKind[]
    ) => {
      return (await codeActionHandler?.({
        textDocument: { uri },
        range: {
          start: { line, character: 0 },
          end: { line, character: 20 },
        },
        context: { diagnostics: [], only },
      })) as Array<{ title: string; kind?: string; edit?: { documentChanges?: unknown[] } }>;
    },
    notifyConfigChanged: async () => {
      await configChangeHandler?.({ settings: {} });
    },
    notifyWatchedFiles: (uris: string[]) => {
      watchedFilesHandler?.({
        changes: uris.map((uri) => ({ uri, type: 2 })),
      });
    },
    shutdown: () => shutdownHandler?.(),
  };
}

describe("LSP server lifecycle, stale-version re-lint & close-during-parse (C1, H3, M2, M6)", () => {
  it("synchronously re-lints live document in onCodeAction when buffer version changed within debounce window (C1)", async () => {
    await getPrismParser(); // Warm WASM

    const root = createTempDir("prismcop-server-c1-");
    writeFileSync(path.join(root, ".ruby-version"), "3.0.6\n", "utf8");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const folderUri = pathToFileURL(root).href;
    const fileUri = pathToFileURL(path.join(root, "app/models/user.rb")).href;

    const harness = createServerTestHarness({
      [folderUri]: { fixAll: { includeUnsafe: true } },
    });
    await harness.initialize([folderUri]);

    // Open v1 and wait for initial lint
    harness.openDoc(
      fileUri,
      1,
      "# frozen_string_literal: true\nx = YAML.load(a)\n"
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.workspaceManager.hasDocumentVersion(fileUri, 1)).toBe(true);

    // User inserts a header comment (v2). Before the 25ms debounce timer fires,
    // request SourceFixAll immediately!
    const v2Text =
      "# frozen_string_literal: true\n# added header comment\nx = YAML.load(a)\n";
    harness.updateDoc(fileUri, 2, v2Text);

    const actions = await harness.requestCodeActions(fileUri, 0, [
      CodeActionKind.SourceFixAll,
    ]);
    expect(actions).toHaveLength(1);

    const docEdit = actions[0]?.edit?.documentChanges?.[0] as TextDocumentEdit;
    expect(docEdit.textDocument).toEqual({ uri: fileUri, version: 2 });
    // Edit must target line 2 (NOT line 1's header comment!)
    expect(docEdit.edits[0]?.range.start.line).toBe(2);
    expect(docEdit.edits[0]?.newText).toBe("safe_load");

    const lines = v2Text.split("\n");
    const edit = docEdit.edits[0]!;
    const targetLine = lines[edit.range.start.line]!;
    lines[edit.range.start.line] =
      targetLine.slice(0, edit.range.start.character) +
      edit.newText +
      targetLine.slice(edit.range.end.character);
    expect(lines.join("\n")).toBe(
      "# frozen_string_literal: true\n# added header comment\nx = YAML.safe_load(a)\n"
    );

    harness.shutdown();
  });

  it("does not leak FixerStore entries or publish stale diagnostics if document closes while loadPrism() is pending (M6)", async () => {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });

    setPrismLoaderForTests(async () => {
      await gate;
      return loadPrism();
    });

    const root = createTempDir("prismcop-server-close-");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const fileUri = pathToFileURL(path.join(root, "app/models/user.rb")).href;

    const harness = createServerTestHarness();
    await harness.initialize([pathToFileURL(root).href]);

    harness.openDoc(fileUri, 1, "binding.pry\n");
    // Close document BEFORE loadPrism() resolves
    harness.closeDoc(fileUri);

    resolveGate();
    await new Promise((r) => setTimeout(r, 30));

    expect(harness.workspaceManager.hasStoredFixes(fileUri)).toBe(false);
    // The last diagnostic event for fileUri must be the empty close clear (`[]`)
    const eventsForUri = harness.publishedDiagnostics.filter(
      (d) => d.uri === fileUri
    );
    expect(eventsForUri[eventsForUri.length - 1]?.diagnostics).toEqual([]);

    harness.shutdown();
  });

  it("notifies user once via showErrorMessage if WASM load fails, then recovers on retry (H3)", async () => {
    let shouldFail = true;
    setPrismLoaderForTests(async () => {
      if (shouldFail) {
        throw new Error("prism.wasm missing");
      }
      return loadPrism();
    });

    const root = createTempDir("prismcop-server-err-");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const fileUri = pathToFileURL(path.join(root, "app/models/user.rb")).href;

    const harness = createServerTestHarness();
    await harness.initialize([pathToFileURL(root).href]);

    harness.openDoc(fileUri, 1, "binding.pry\n");
    await new Promise((r) => setTimeout(r, 20));
    harness.updateDoc(fileUri, 2, "binding.pry\n\n");
    await new Promise((r) => setTimeout(r, 40));

    // Only one error popup despite two failed validations
    expect(harness.errorMessages).toHaveLength(1);
    expect(harness.errorMessages[0]).toContain("prism.wasm missing");

    // Flip loader to succeed and trigger another edit -> server recovers cleanly
    shouldFail = false;
    harness.updateDoc(
      fileUri,
      3,
      "# frozen_string_literal: true\nbinding.pry\n"
    );
    await new Promise((r) => setTimeout(r, 50));

    const lastPublished =
      harness.publishedDiagnostics[harness.publishedDiagnostics.length - 1];
    expect(lastPublished?.version).toBe(3);
    expect(lastPublished?.diagnostics.map((d) => d.code)).toEqual([
      "Lint/Debugger",
    ]);

    harness.shutdown();
  });
});
