process.env["PRISMCOP_TEST_NO_AUTOSTART"] = "1";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Connection,
  type DocumentSymbol,
  type DocumentSymbolParams,
  type InitializeParams,
  type InitializeResult,
  type PublishDiagnosticsParams,
  type Range,
  SymbolKind,
  type TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { parseRuby } from "../server/src/parser.js";
import { registerServerHandlers } from "../server/src/server.js";
import { buildDocumentSymbols } from "../server/src/symbols.js";
import { WorkspaceManager } from "../server/src/workspaceManager.js";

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

function assertRangeContains(outer: Range, inner: Range): void {
  const startOk =
    inner.start.line > outer.start.line ||
    (inner.start.line === outer.start.line &&
      inner.start.character >= outer.start.character);
  const endOk =
    inner.end.line < outer.end.line ||
    (inner.end.line === outer.end.line &&
      inner.end.character <= outer.end.character);
  expect(startOk).toBe(true);
  expect(endOk).toBe(true);
}

function assertValidSymbolTree(symbols: readonly DocumentSymbol[]): void {
  for (const sym of symbols) {
    expect(sym.name.length).toBeGreaterThan(0);
    assertRangeContains(sym.range, sym.selectionRange);
    if (sym.children) {
      assertValidSymbolTree(sym.children);
    }
  }
}

describe("buildDocumentSymbols (Phase 2 Outline)", () => {
  it("builds a hierarchical tree for modules, classes, superclasses, methods, singleton methods, and Rails DSLs", async () => {
    const source = [
      "# frozen_string_literal: true",
      "",
      "module Admin",
      "  class UsersController < ApplicationController",
      "    before_action :authenticate_user!, only: [:index, :show]",
      "    after_action :log_audit",
      "    around_action :wrap_transaction",
      "",
      "    def index",
      "      scope = :local_var",
      "      has_many(:not_a_dsl_inside_method)",
      "    end",
      "",
      "    def self.find_active(id, active: true)",
      "      id",
      "    end",
      "",
      "    class << self",
      "      def batch_sync(ids)",
      "        ids",
      "      end",
      "    end",
      "",
      "    private def helper_method(flag = false)",
      "      flag",
      "    end",
      "  end",
      "",
      "  class User < ApplicationRecord",
      "    belongs_to :account",
      "    has_many :orders, dependent: :destroy",
      "    has_one :profile",
      "    scope :active, -> { where(active: true) }",
      "    validates :email, presence: true",
      "    validate :check_quota",
      "  end",
      "end",
      "",
    ].join("\n");

    const parsed = await parseRuby(source);
    const symbols = buildDocumentSymbols(parsed);
    assertValidSymbolTree(symbols);

    expect(symbols).toHaveLength(1);
    const adminMod = symbols[0]!;
    expect(adminMod.name).toBe("Admin");
    expect(adminMod.kind).toBe(SymbolKind.Module);
    expect(adminMod.children).toHaveLength(2);

    // Controller class
    const controller = adminMod.children![0]!;
    expect(controller.name).toBe("UsersController");
    expect(controller.detail).toBe("ApplicationController");
    expect(controller.kind).toBe(SymbolKind.Class);

    const controllerChildren = controller.children ?? [];
    expect(
      controllerChildren.map((c) => ({
        name: c.name,
        kind: c.kind,
        detail: c.detail,
      }))
    ).toEqual([
      {
        name: "before_action :authenticate_user!",
        kind: SymbolKind.Event,
        detail: "only: [:index, :show]",
      },
      {
        name: "after_action :log_audit",
        kind: SymbolKind.Event,
        detail: undefined,
      },
      {
        name: "around_action :wrap_transaction",
        kind: SymbolKind.Event,
        detail: undefined,
      },
      {
        name: "index",
        kind: SymbolKind.Method,
        detail: undefined,
      },
      {
        name: "self.find_active",
        kind: SymbolKind.Method,
        detail: "(id, active: true)",
      },
      {
        name: "self.batch_sync",
        kind: SymbolKind.Method,
        detail: "(ids)",
      },
      {
        name: "helper_method",
        kind: SymbolKind.Method,
        detail: "(flag = false)",
      },
    ]);

    // Model class
    const model = adminMod.children![1]!;
    expect(model.name).toBe("User");
    expect(model.detail).toBe("ApplicationRecord");
    expect(model.kind).toBe(SymbolKind.Class);

    expect(
      (model.children ?? []).map((c) => ({
        name: c.name,
        kind: c.kind,
        detail: c.detail,
      }))
    ).toEqual([
      {
        name: "belongs_to :account",
        kind: SymbolKind.Property,
        detail: undefined,
      },
      {
        name: "has_many :orders",
        kind: SymbolKind.Property,
        detail: "dependent: :destroy",
      },
      {
        name: "has_one :profile",
        kind: SymbolKind.Property,
        detail: undefined,
      },
      {
        name: "scope :active",
        kind: SymbolKind.Property,
        detail: "-> { where(active: true) }",
      },
      {
        name: "validates :email",
        kind: SymbolKind.Property,
        detail: "presence: true",
      },
      {
        name: "validate :check_quota",
        kind: SymbolKind.Property,
        detail: undefined,
      },
    ]);
  });

  it("handles versioned ActiveRecord::Migration superclasses and parenless method parameters", async () => {
    const source = [
      "class CreateUsers < ActiveRecord::Migration[7.1]",
      "  def change",
      "    create_table :users",
      "  end",
      "",
      "  def migrate direction, limit = 10",
      "    direction",
      "  end",
      "end",
      "",
    ].join("\n");

    const parsed = await parseRuby(source);
    const symbols = buildDocumentSymbols(parsed);
    assertValidSymbolTree(symbols);

    expect(symbols).toHaveLength(1);
    expect(symbols[0]?.name).toBe("CreateUsers");
    expect(symbols[0]?.detail).toBe("ActiveRecord::Migration[7.1]");
    expect(symbols[0]?.children?.map((c) => [c.name, c.detail])).toEqual([
      ["change", undefined],
      ["migrate", "(direction, limit = 10)"],
    ]);
  });

  it("computes accurate UTF-16 ranges on multibyte UTF-8 comments and CRLF endings", async () => {
    const source = [
      "# 🚀 日本語コメント café",
      "class Greeter",
      "  def greet(name) # 👋",
      "    \"こんにちは #{name}\"",
      "  end",
      "end",
      "",
    ].join("\r\n");

    const parsed = await parseRuby(source);
    const symbols = buildDocumentSymbols(parsed);
    assertValidSymbolTree(symbols);

    expect(symbols).toHaveLength(1);
    const cls = symbols[0]!;
    expect(cls.name).toBe("Greeter");
    expect(cls.range.start).toEqual({ line: 1, character: 0 });
    expect(cls.selectionRange).toEqual({
      start: { line: 1, character: 6 },
      end: { line: 1, character: 13 },
    });

    const method = cls.children![0]!;
    expect(method.name).toBe("greet");
    expect(method.detail).toBe("(name)");
    expect(method.selectionRange).toEqual({
      start: { line: 2, character: 6 },
      end: { line: 2, character: 11 },
    });
  });

  it("remains fault-tolerant and returns partial symbols on incomplete syntax", async () => {
    const source = [
      "class BrokenService",
      "  def ok_method",
      "    1",
      "  end",
      "",
      "  def unclosed_method(x)",
      "    x + 1",
      "",
    ].join("\n");

    const parsed = await parseRuby(source);
    expect(parsed.result.errors.length).toBeGreaterThan(0);

    const symbols = buildDocumentSymbols(parsed);
    assertValidSymbolTree(symbols);

    expect(symbols).toHaveLength(1);
    expect(symbols[0]?.name).toBe("BrokenService");
    expect(symbols[0]?.children?.map((c) => c.name)).toContain("ok_method");
    expect(symbols[0]?.children?.map((c) => c.name)).toContain("unclosed_method");
  });

  it("never emits empty symbol names on incomplete `def ` at EOF and sanitizes multiline superclass recovery (C2)", async () => {
    for (const [src, expectedName] of [
      ["def ", "method"],
      ["def self.", "self.method"],
      ["class ", "class"],
      ["module ", "module"],
    ] as const) {
      const parsed = await parseRuby(src);
      const syms = buildDocumentSymbols(parsed);
      assertValidSymbolTree(syms);
      expect(syms).toHaveLength(1);
      expect(syms[0]?.name).toBe(expectedName);
    }

    const incompleteSuper = await parseRuby(
      "class Foo < \n  def bar\n  end\nend\n"
    );
    const superSyms = buildDocumentSymbols(incompleteSuper);
    assertValidSymbolTree(superSyms);
    expect(superSyms[0]?.name).toBe("Foo");
    expect(superSyms[0]?.detail).toBeUndefined();
  });
});

describe("WorkspaceManager & LSP textDocument/documentSymbol integration", () => {
  it("reuses cached parsed AST after validation and clears on close", async () => {
    const root = createTempDir("prismcop-symbols-wm-");
    mkdirSync(path.join(root, "app/models"), { recursive: true });
    const filePath = path.join(root, "app/models/order.rb");
    writeFileSync(filePath, "", "utf8");
    const uri = pathToFileURL(filePath).href;

    const wm = new WorkspaceManager();
    wm.setWorkspaceFolders([root]);

    const v1 = [
      "# frozen_string_literal: true",
      "class Order < ApplicationRecord",
      "  belongs_to :user",
      "  def total",
      "    100",
      "  end",
      "end",
      "",
    ].join("\n");

    // 1. Validate first -> populates parsedDocs cache
    await wm.validateDocument(uri, v1, 1);

    // 2. Request symbols without passing liveDoc -> served directly from cache
    const cachedSymbols = await wm.getDocumentSymbols(uri);
    expect(cachedSymbols).toHaveLength(1);
    expect(cachedSymbols[0]?.name).toBe("Order");
    expect(cachedSymbols[0]?.children?.map((c) => c.name)).toEqual([
      "belongs_to :user",
      "total",
    ]);

    // 3. Request symbols with a newer liveDoc version -> parses updated text
    const v2 = [
      "# frozen_string_literal: true",
      "class Order < ApplicationRecord",
      "  def subtotal",
      "    50",
      "  end",
      "end",
      "",
    ].join("\n");
    const updatedSymbols = await wm.getDocumentSymbols(uri, {
      version: 2,
      text: v2,
    });
    expect(updatedSymbols[0]?.children?.map((c) => c.name)).toEqual(["subtotal"]);

    // 4. Skipping validation (e.g. disabling PrismCop) clears stale cached AST (m2)
    wm.updateSettings({ enable: false });
    await wm.validateDocument(uri, v2, 3);
    expect(await wm.getDocumentSymbols(uri)).toEqual([]);

    // 5. Clear document -> cache cleared
    wm.clearDocument(uri);
    expect(await wm.getDocumentSymbols(uri)).toEqual([]);
  });

  it("advertises documentSymbolProvider and serves symbols via onDocumentSymbol", async () => {
    const root = createTempDir("prismcop-symbols-lsp-");
    mkdirSync(path.join(root, "app/controllers"), { recursive: true });
    const folderUri = pathToFileURL(root).href;
    const fileUri = pathToFileURL(
      path.join(root, "app/controllers/posts_controller.rb")
    ).href;

    const openDocs = new Map<string, TextDocument>();
    const openListeners: Array<(e: { document: TextDocument }) => void> = [];

    let initHandler: ((p: InitializeParams) => InitializeResult) | undefined;
    let initializedHandler: (() => Promise<void> | void) | undefined;
    let documentSymbolHandler:
      | ((p: DocumentSymbolParams) => Promise<DocumentSymbol[]>)
      | undefined;
    let shutdownHandler: (() => void) | undefined;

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
      onDocumentSymbol: (
        cb: (p: DocumentSymbolParams) => Promise<DocumentSymbol[]>
      ) => {
        documentSymbolHandler = cb;
      },
      onShutdown: (cb: () => void) => {
        shutdownHandler = cb;
      },
      sendDiagnostics: (_params: PublishDiagnosticsParams) => {},
      window: {
        showErrorMessage: () => {},
        showWarningMessage: () => {},
      },
      console: {
        error: () => {},
      },
      workspace: {
        onDidChangeWorkspaceFolders: () => {},
        getWorkspaceFolders: async () => [],
        getConfiguration: async () => ({}),
      },
    } as unknown as Connection;

    registerServerHandlers(mockConnection, mockDocuments, { debounceMs: 20 });

    const initResult = initHandler?.({
      processId: null,
      rootUri: folderUri,
      capabilities: {},
      workspaceFolders: [{ uri: folderUri, name: "ws" }],
    });
    expect(initResult?.capabilities.documentSymbolProvider).toBe(true);
    await initializedHandler?.();

    const doc = TextDocument.create(
      fileUri,
      "ruby",
      1,
      [
        "# frozen_string_literal: true",
        "class PostsController < ApplicationController",
        "  before_action :set_post",
        "  def show",
        "    render json: @post",
        "  end",
        "end",
        "",
      ].join("\n")
    );
    openDocs.set(fileUri, doc);
    for (const l of openListeners) l({ document: doc });

    const symbols = await documentSymbolHandler?.({
      textDocument: { uri: fileUri },
    });
    expect(symbols).toBeDefined();
    assertValidSymbolTree(symbols!);
    expect(symbols).toHaveLength(1);
    expect(symbols![0]?.name).toBe("PostsController");
    expect(symbols![0]?.detail).toBe("ApplicationController");
    expect(symbols![0]?.children?.map((c) => [c.name, c.kind])).toEqual([
      ["before_action :set_post", SymbolKind.Event],
      ["show", SymbolKind.Method],
    ]);

    shutdownHandler?.();
  });
});
