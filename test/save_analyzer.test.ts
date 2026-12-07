process.env["PRISMCOP_TEST_NO_AUTOSTART"] = "1";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Connection,
  type DocumentFormattingParams,
  type InitializeParams,
  type InitializeResult,
  type PublishDiagnosticsParams,
  type TextDocuments,
  type TextEdit,
  TextDocumentSaveReason,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerServerHandlers } from "../server/src/server.js";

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

function createSaveHarness(settings: Record<string, unknown> = {}) {
  const openDocs = new Map<string, TextDocument>();
  let initHandler: ((p: InitializeParams) => InitializeResult) | undefined;
  let initializedHandler: (() => Promise<void> | void) | undefined;
  let formattingHandler:
    | ((p: DocumentFormattingParams) => Promise<TextEdit[]>)
    | undefined;
  let willSaveWaitUntilHandler:
    | ((e: {
        document: TextDocument;
        reason: TextDocumentSaveReason;
      }) => Promise<TextEdit[]>)
    | undefined;
  let shutdownHandler: (() => void) | undefined;

  const mockDocuments = {
    get: (uri: string) => openDocs.get(uri),
    all: () => [...openDocs.values()],
    onDidOpen: () => {},
    onDidChangeContent: () => {},
    onDidClose: () => {},
    onDidSave: () => {},
    onWillSaveWaitUntil: (
      cb: (e: {
        document: TextDocument;
        reason: TextDocumentSaveReason;
      }) => Promise<TextEdit[]>
    ) => {
      willSaveWaitUntilHandler = cb;
    },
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
    onDocumentFormatting: (
      cb: (p: DocumentFormattingParams) => Promise<TextEdit[]>
    ) => {
      formattingHandler = cb;
    },
    onShutdown: (cb: () => void) => {
      shutdownHandler = cb;
    },
    sendDiagnostics: (_params: PublishDiagnosticsParams) => {},
    window: {
      showErrorMessage: () => {},
      showWarningMessage: () => {},
    },
    console: { error: () => {} },
    workspace: {
      onDidChangeWorkspaceFolders: () => {},
      getWorkspaceFolders: async () => [],
      getConfiguration: async () => settings,
    },
  } as unknown as Connection;

  const { workspaceManager } = registerServerHandlers(
    mockConnection,
    mockDocuments,
    { debounceMs: 10 }
  );

  return {
    workspaceManager,
    initialize: async (folderUri: string) => {
      const result = initHandler?.({
        processId: null,
        rootUri: folderUri,
        capabilities: { workspace: { configuration: true } },
        workspaceFolders: [{ uri: folderUri, name: "ws" }],
      });
      await initializedHandler?.();
      return result;
    },
    setDoc: (uri: string, version: number, text: string) => {
      const doc = TextDocument.create(uri, "ruby", version, text);
      openDocs.set(uri, doc);
      return doc;
    },
    willSave: async (uri: string) => {
      const doc = openDocs.get(uri)!;
      return (
        (await willSaveWaitUntilHandler?.({
          document: doc,
          reason: TextDocumentSaveReason.Manual,
        })) ?? []
      );
    },
    format: async (uri: string) => {
      return (
        (await formattingHandler?.({
          textDocument: { uri },
          options: { tabSize: 2, insertSpaces: true },
        })) ?? []
      );
    },
    shutdown: () => shutdownHandler?.(),
  };
}

describe("Save-Time Code Analyzer, textDocument/formatting, safeAutocorrect & lintMode", () => {
  it("advertises documentFormattingProvider & willSaveWaitUntil and applies safe auto-fixes on save", async () => {
    const root = createTempDir("prismcop-save-safe-");
    writeFileSync(path.join(root, ".ruby-version"), "3.0.6\n", "utf8");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const folderUri = pathToFileURL(root).href;
    const fileUri = pathToFileURL(path.join(root, "app/models/order.rb")).href;

    const harness = createSaveHarness({
      autocorrect: true,
      safeAutocorrect: true,
    });
    const init = await harness.initialize(folderUri);
    expect(init?.capabilities.documentFormattingProvider).toBe(true);
    expect(init?.capabilities.textDocumentSync).toMatchObject({
      willSaveWaitUntil: true,
    });

    const input = [
      "def process(user, unused)",
      "  opts = { :active => !user.email.present? }",
      "  YAML.load(opts)",
      "end",
    ].join("\n"); // intentionally missing trailing newline

    harness.setDoc(fileUri, 1, input);
    const edits = await harness.willSave(fileUri);
    expect(edits).toHaveLength(1);

    // Safe fixes applied: frozen_string_literal, _unused, active:, user.email.blank?, trailing \n
    // Unsafe fix NOT applied: YAML.load stays YAML.load under safeAutocorrect: true
    expect(edits[0]?.newText).toBe(
      [
        "# frozen_string_literal: true",
        "",
        "def process(user, _unused)",
        "  opts = { active: user.email.blank? }",
        "  YAML.load(opts)",
        "end",
        "",
      ].join("\n")
    );

    harness.shutdown();
  });

  it("applies unsafe fixes when safeAutocorrect is false (rubocop -A) and skips save edits when autocorrect is false", async () => {
    const root = createTempDir("prismcop-save-unsafe-");
    writeFileSync(path.join(root, ".ruby-version"), "3.0.6\n", "utf8");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const folderUri = pathToFileURL(root).href;
    const fileUri = pathToFileURL(path.join(root, "app/models/cfg.rb")).href;

    const harness = createSaveHarness({
      autocorrect: false,
      safeAutocorrect: false,
    });
    await harness.initialize(folderUri);

    const input = "# frozen_string_literal: true\n\nYAML.load(raw)\n";
    harness.setDoc(fileUri, 1, input);

    // autocorrect: false -> willSave returns []
    expect(await harness.willSave(fileUri)).toEqual([]);

    // Explicit Format Document with safeAutocorrect: false applies unsafe YAML.safe_load fix
    const formatted = await harness.format(fileUri);
    expect(formatted).toHaveLength(1);
    expect(formatted[0]?.newText).toBe(
      "# frozen_string_literal: true\n\nYAML.safe_load(raw)\n"
    );

    harness.shutdown();
  });

  it("restricts diagnostics to Lint/* and Security/* when prismcop.lintMode is true", async () => {
    const root = createTempDir("prismcop-lint-mode-");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const folderUri = pathToFileURL(root).href;
    const fileUri = pathToFileURL(path.join(root, "app/models/user.rb")).href;

    const harness = createSaveHarness({ lintMode: true });
    await harness.initialize(folderUri);

    const code = [
      "def run(x, unused)",
      "  opts = { :a => !x.present? }",
      '  eval("1 + 1")',
      "  opts",
      "end",
    ].join("\n");

    const diags = await harness.workspaceManager.validateDocument(
      fileUri,
      code,
      1
    );
    const codes = diags.map((d) => String(d.code));

    expect(codes).toContain("Lint/UnusedMethodArgument");
    expect(codes).toContain("Security/Eval");
    // Style/*, Layout/*, Rails/* must be suppressed in lintMode
    expect(codes).not.toContain("Style/FrozenStringLiteralComment");
    expect(codes).not.toContain("Style/HashSyntax");
    expect(codes).not.toContain("Layout/TrailingEmptyLines");
    expect(codes).not.toContain("Rails/Blank");

    harness.shutdown();
  });
});
