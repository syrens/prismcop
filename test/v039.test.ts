import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Connection,
  Diagnostic,
  InitializeParams,
  InitializeResult,
  TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { runCli } from "../cli/src/index.js";
import { isNonRubyTemplateFile } from "../server/src/config.js";
import { LintEngine } from "../server/src/engine.js";
import { INDEX_CACHE_SCHEMA_VERSION } from "../server/src/navigation/diskCache.js";
import { prismVersionForTarget } from "../server/src/parser.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import { frozenStringLiteralCommentRule } from "../server/src/rules/style/frozenStringLiteralComment.js";
import { registerServerHandlers } from "../server/src/server.js";
import type { LintContext, WorkspaceConfig } from "../server/src/types.js";
import { WorkspaceManager } from "../server/src/workspaceManager.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(
  major: number,
  minor: number,
  overrides: Partial<WorkspaceConfig> = {}
): WorkspaceConfig {
  return {
    targetRubyVersion: Number(`${major}.${minor}`),
    targetRubyVersionParts: { major, minor },
    excludePatterns: [],
    disabledRules: new Set<string>(),
    severityOverrides: new Map(),
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PrismCop v0.3.9", () => {
  it("ships 85 rules (+ Lint/Syntax = 86 total cops), preserves schemaVersion 3, and maps Ruby 4.1 grammar", () => {
    expect(ALL_RULES).toHaveLength(85);
    expect(INDEX_CACHE_SCHEMA_VERSION).toBe(3);
    expect(prismVersionForTarget(3.3)).toBe("3.3");
    expect(prismVersionForTarget(3.4)).toBe("3.4");
    expect(prismVersionForTarget(3.5)).toBe("4.0");
    expect(prismVersionForTarget(3.91)).toBe("4.0");
    expect(prismVersionForTarget(4.0)).toBe("4.0");
    expect(prismVersionForTarget(4.1)).toBe("4.1");
    expect(prismVersionForTarget(4.2)).toBe("4.1");
  });

  describe("Lint/ObjectSpaceId2Ref", () => {
    it("flags ObjectSpace._id2ref and ::ObjectSpace._id2ref only (diagnostic-only)", async () => {
      const engine = new LintEngine(ALL_RULES);
      const flagged = [
        "ObjectSpace._id2ref(id)",
        "::ObjectSpace._id2ref(id)",
        "ObjectSpace&._id2ref(id)",
        "",
      ].join("\n");
      const res = await engine.lint(flagged, "lib/a.rb", makeConfig(4, 0));
      const hits = res.offenses.filter(
        (o) => o.code === "Lint/ObjectSpaceId2Ref"
      );
      expect(hits).toHaveLength(3);
      expect(hits.every((h) => h.fix === undefined)).toBe(true);
      expect(hits[0]!.message).toContain("Ruby 4.0");
      expect(hits[0]!.message).toContain("Ruby 4.1");

      const safe = [
        "obj._id2ref(id)",
        "Foo::ObjectSpace._id2ref(id)",
        "_id2ref(id)",
        "ObjectSpace::WeakMap.new",
        "",
      ].join("\n");
      const resSafe = await engine.lint(safe, "lib/a.rb", makeConfig(4, 0));
      expect(
        resSafe.offenses.filter((o) => o.code === "Lint/ObjectSpaceId2Ref")
      ).toHaveLength(0);
    });
  });

  describe("Lint/ToSetArguments", () => {
    it("flags .to_set(...) and &.to_set(...) with non-block args and skips no-arg / block-only / &:id", async () => {
      const engine = new LintEngine(ALL_RULES);
      const flagged = [
        "items.to_set(SortedSet)",
        "items&.to_set(SortedSet)",
        "self.to_set(SortedSet)",
        "items.to_set(*args)",
        "items.to_set(option: true)",
        "items.to_set(CustomSet) { |x| x.id }",
        "",
      ].join("\n");
      const res = await engine.lint(flagged, "lib/a.rb", makeConfig(4, 0));
      const hits = res.offenses.filter((o) => o.code === "Lint/ToSetArguments");
      expect(hits).toHaveLength(6);
      expect(hits.every((h) => h.fix === undefined)).toBe(true);

      const safe = [
        "items.to_set",
        "items.to_set()",
        "items&.to_set",
        "items.to_set { |x| x.id }",
        "items.to_set(&:id)",
        "to_set(items)",
        "SortedSet.new(items)",
        "",
      ].join("\n");
      const resSafe = await engine.lint(safe, "lib/a.rb", makeConfig(4, 0));
      expect(
        resSafe.offenses.filter((o) => o.code === "Lint/ToSetArguments")
      ).toHaveLength(0);
    });
  });

  describe("Lint/Ruby2Keywords", () => {
    it("flags receiverless / self. ruby2_keywords with >= 1 arg on Ruby >= 3.0 only", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "ruby2_keywords :foo",
        "self.ruby2_keywords :bar",
        "ruby2_keywords(:a, :b)",
        "ruby2_keywords def foo(*args); end",
        "",
      ].join("\n");

      const res30 = await engine.lint(code, "lib/a.rb", makeConfig(3, 0));
      const hits = res30.offenses.filter((o) => o.code === "Lint/Ruby2Keywords");
      expect(hits).toHaveLength(4);
      expect(hits.every((h) => h.fix === undefined)).toBe(true);

      const res27 = await engine.lint(code, "lib/a.rb", makeConfig(2, 7));
      expect(
        res27.offenses.filter((o) => o.code === "Lint/Ruby2Keywords")
      ).toHaveLength(0);

      const safe = [
        "obj.ruby2_keywords :foo",
        "ruby2_keywords",
        "ruby2_keywords()",
        "ruby2_keywords = 1",
        "ruby2_keywords",
        "def ruby2_keywords(name); name; end",
        "",
      ].join("\n");
      const resSafe = await engine.lint(safe, "lib/a.rb", makeConfig(3, 4));
      expect(
        resSafe.offenses.filter((o) => o.code === "Lint/Ruby2Keywords")
      ).toHaveLength(0);
    });
  });

  describe("Security/Open Ruby 4.0 pipe message", () => {
    it("mentions Ruby 4.0 pipe-command removal for static and interpolated leading-pipe strings", async () => {
      const engine = new LintEngine(ALL_RULES);
      const res = await engine.lint(
        'open("|whoami")\nopen("|#{cmd}")\n',
        "lib/a.rb",
        makeConfig(4, 0)
      );
      const hits = res.offenses.filter((o) => o.code === "Security/Open");
      expect(hits).toHaveLength(2);
      for (const hit of hits) {
        expect(hit.message).toContain("Ruby 4.0");
        expect(hit.message).toContain("Kernel#open");
      }
    });
  });

  describe("Ruby 4.0 & 4.1 syntax grammar support", () => {
    it("parses leading logical operators with 0 Lint/Syntax errors on 4.0 and flags them on 3.4", async () => {
      const engine = new LintEngine(ALL_RULES);
      const snippets = [
        "a\n  && b\n",
        "a\n  || b\n",
        "a\n  and b\n",
        "a\n  or b\n",
      ];
      for (const src of snippets) {
        const res40 = await engine.lint(src, "lib/a.rb", makeConfig(4, 0));
        expect(
          res40.offenses.filter((o) => o.code === "Lint/Syntax"),
          `4.0: ${src}`
        ).toHaveLength(0);

        const res34 = await engine.lint(src, "lib/a.rb", makeConfig(3, 4));
        expect(
          res34.offenses.filter((o) => o.code === "Lint/Syntax").length,
          `3.4: ${src}`
        ).toBeGreaterThanOrEqual(1);
      }
    });

    it("parses trailing commas in parameter lists with 0 Lint/Syntax errors on 4.1 and flags them on 4.0", async () => {
      const engine = new LintEngine(ALL_RULES);
      const snippets = [
        "def foo(a:, b:,); end\n",
        "def foo(a, b,); end\n",
      ];
      for (const src of snippets) {
        const res41 = await engine.lint(src, "lib/a.rb", makeConfig(4, 1));
        expect(
          res41.offenses.filter((o) => o.code === "Lint/Syntax"),
          `4.1: ${src}`
        ).toHaveLength(0);

        const res40 = await engine.lint(src, "lib/a.rb", makeConfig(4, 0));
        expect(
          res40.offenses.filter((o) => o.code === "Lint/Syntax").length,
          `4.0: ${src}`
        ).toBeGreaterThanOrEqual(1);
      }
    });
  });

  describe("Unified non-Ruby template guard & L1/L2/L3 carryovers", () => {
    it("skips .erb/.rhtml/.rxml/.haml/.slim/.liquid everywhere, keeps .jbuilder/.builder active, preserves view F12, and passes L1/L3", async () => {
      const root = createTempDir("prismcop-v039-tpl-");
      mkdirSync(path.join(root, "app/controllers"), { recursive: true });
      mkdirSync(path.join(root, "app/views/orders"), { recursive: true });
      writeFileSync(path.join(root, ".ruby-version"), "3.3.6\n", "utf8");
      writeFileSync(
        path.join(root, "Gemfile.lock"),
        "GEM\n  specs:\n    rails (7.1.3)\n",
        "utf8"
      );

      const templateContent = "<h1><%= @order.name %></h1>   \n%p hi";
      const templateRelPaths = [
        "app/views/orders/index.html.erb",
        "app/views/orders/index.rhtml",
        "app/views/orders/index.rxml",
        "app/views/orders/index.haml",
        "app/views/orders/index.slim",
        "app/views/orders/index.liquid",
      ];
      for (const rel of templateRelPaths) {
        expect(isNonRubyTemplateFile(rel)).toBe(true);
        writeFileSync(path.join(root, rel), templateContent, "utf8");
      }

      // Pure Ruby templates stay active
      for (const rel of [
        "app/views/orders/index.json.jbuilder",
        "app/views/orders/feed.xml.builder",
      ]) {
        expect(isNonRubyTemplateFile(rel)).toBe(false);
      }

      const controllerPath = path.join(
        root,
        "app/controllers/orders_controller.rb"
      );
      const controllerContent = [
        "# frozen_string_literal: true",
        "",
        "# Orders controller",
        "class OrdersController < ApplicationController",
        "  def index",
        "  end",
        "end",
        "",
      ].join("\n");
      writeFileSync(controllerPath, controllerContent, "utf8");

      const engine = new LintEngine(ALL_RULES);
      const cfg = makeConfig(3, 3, {
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
      });
      const wm = new WorkspaceManager(ALL_RULES);
      wm.setWorkspaceFolders([root]);
      const fullRange = {
        start: { line: 0, character: 0 },
        end: { line: 1, character: 5 },
      };

      for (const rel of templateRelPaths) {
        const abs = path.join(root, rel);
        const uri = pathToFileURL(abs).href;
        expect((await engine.lint(templateContent, abs, cfg, root)).offenses).toEqual([]);
        expect((await wm.lintDocument(uri, templateContent)).skipped).toBe(true);
        expect(wm.validateDocumentSync(uri, templateContent, 1)).toEqual([]);
        expect(await wm.formatDocument(uri, templateContent)).toEqual([]);
        expect(await wm.getWillSaveEdits(uri, templateContent)).toEqual([]);
        expect(
          wm.getCodeActions(uri, fullRange, undefined, {
            version: 1,
            text: templateContent,
          })
        ).toEqual([]);

        // L3: navigation and outline short-circuit before WASM parsing
        expect(
          await wm.getDefinition(
            uri,
            { line: 0, character: 5 },
            { version: 1, text: templateContent }
          )
        ).toBeNull();
        expect(
          await wm.getHover(
            uri,
            { line: 0, character: 5 },
            { version: 1, text: templateContent }
          )
        ).toBeNull();
        expect(
          await wm.getReferences(
            uri,
            { line: 0, character: 5 },
            true,
            { version: 1, text: templateContent }
          )
        ).toEqual([]);
        expect(
          await wm.prepareRename(
            uri,
            { line: 0, character: 5 },
            { version: 1, text: templateContent }
          )
        ).toBeNull();
        expect(
          await wm.rename(
            uri,
            { line: 0, character: 5 },
            "other",
            { version: 1, text: templateContent }
          )
        ).toBeNull();
        expect(
          await wm.getDocumentSymbols(uri, {
            version: 1,
            text: templateContent,
          })
        ).toEqual([]);

        // Defense-in-depth directly on Style/FrozenStringLiteralComment
        const reported: unknown[] = [];
        const fakeCtx: LintContext = {
          source: templateContent,
          buffer: Buffer.from(templateContent, "utf8"),
          comments: [],
          filePath: abs,
          relativePath: rel,
          workspaceRoot: root,
          targetRubyVersion: 3.3,
          targetRubyVersionParts: { major: 3, minor: 3 },
          targetRailsVersion: 7.1,
          targetRailsVersionParts: { major: 7, minor: 1 },
          ancestors: [],
          report: (o) => reported.push(o),
          nodeText: () => "",
          copOptions: () => undefined,
        };
        frozenStringLiteralCommentRule.check({} as never, fakeCtx);
        expect(reported, rel).toEqual([]);
      }

      // Pure Ruby .jbuilder / .builder files still get flagged by FrozenStringLiteralComment
      for (const rel of [
        "app/views/orders/index.json.jbuilder",
        "app/views/orders/feed.xml.builder",
      ]) {
        const res = await engine.lint(
          "json.id 1\n",
          path.join(root, rel),
          cfg,
          root
        );
        expect(
          res.offenses.some((o) => o.code === "Style/FrozenStringLiteralComment"),
          rel
        ).toBe(true);
      }

      // Controller def index -> index.html.erb F12 jump remains intact
      const defLinks = await wm.getDefinition(
        pathToFileURL(controllerPath).href,
        { line: 4, character: 7 },
        { version: 1, text: controllerContent }
      );
      expect(defLinks).not.toBeNull();
      expect(defLinks![0]!.targetUri).toBe(
        pathToFileURL(path.join(root, "app/views/orders/index.html.erb")).href
      );
      wm.dispose();

      // L1: registerServerHandlers with TextDocument languageId: "ruby" for .html.erb, .haml, .slim
      const sentDiagnostics = new Map<string, Diagnostic[]>();
      const openDocs = new Map<string, TextDocument>();
      const openListeners: Array<(e: { document: TextDocument }) => void> = [];
      let initHandler: ((p: InitializeParams) => InitializeResult) | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let codeActionHandler: ((p: any) => Promise<any[]>) | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let formattingHandler: ((p: any) => Promise<any[]>) | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let docSymbolHandler: ((p: any) => Promise<any[]>) | undefined;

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
        onInitialized: () => {},
        onDidChangeConfiguration: () => {},
        onDidChangeWatchedFiles: () => {},
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        onCodeAction: (cb: (p: any) => Promise<any[]>) => {
          codeActionHandler = cb;
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        onDocumentFormatting: (cb: (p: any) => Promise<any[]>) => {
          formattingHandler = cb;
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        onDocumentSymbol: (cb: (p: any) => Promise<any[]>) => {
          docSymbolHandler = cb;
        },
        onShutdown: () => {},
        onExit: () => {},
        sendDiagnostics: (p: { uri: string; diagnostics: Diagnostic[] }) => {
          sentDiagnostics.set(p.uri, p.diagnostics);
        },
        window: {
          showWarningMessage: () => {},
          showErrorMessage: () => {},
        },
        console: {
          error: () => {},
        },
      } as unknown as Connection;

      const { dispose } = registerServerHandlers(mockConnection, mockDocuments, {
        debounceMs: 0,
      });
      initHandler!({
        processId: null,
        rootUri: pathToFileURL(root).href,
        capabilities: {},
        workspaceFolders: [{ uri: pathToFileURL(root).href, name: "tpl" }],
      } as InitializeParams);

      for (const rel of [
        "app/views/orders/index.html.erb",
        "app/views/orders/index.haml",
        "app/views/orders/index.slim",
      ]) {
        const uri = pathToFileURL(path.join(root, rel)).href;
        const doc = TextDocument.create(uri, "ruby", 1, templateContent);
        openDocs.set(uri, doc);
        for (const cb of openListeners) cb({ document: doc });
        await new Promise((r) => setTimeout(r, 20));

        expect(sentDiagnostics.get(uri) ?? [], rel).toEqual([]);
        expect(
          await codeActionHandler!({
            textDocument: { uri },
            range: fullRange,
            context: { diagnostics: [] },
          }),
          rel
        ).toEqual([]);
        expect(
          await formattingHandler!({
            textDocument: { uri },
            options: { tabSize: 2, insertSpaces: true },
          }),
          rel
        ).toEqual([]);
        expect(
          await docSymbolHandler!({ textDocument: { uri } }),
          rel
        ).toEqual([]);
      }
      dispose();

      // Direct CLI and --stdin skip .haml, .slim, and .html.erb cleanly
      for (const rel of [
        "app/views/orders/index.html.erb",
        "app/views/orders/index.haml",
        "app/views/orders/index.slim",
      ]) {
        const abs = path.join(root, rel);
        let out = "";
        let err = "";
        const exitDirect = await runCli(
          ["--auto-correct", "--no-cache", "--format", "json", abs],
          { cwd: root, stdout: (c) => { out += c; }, stderr: (c) => { err += c; } }
        );
        expect(exitDirect, rel).toBe(0);
        expect(err, rel).toBe("");
        expect(JSON.parse(out).summary.offense_count, rel).toBe(0);
        expect(readFileSync(abs, "utf8"), rel).toBe(templateContent);

        out = "";
        err = "";
        const exitStdin = await runCli(
          ["--no-cache", "--format", "json", "--stdin", rel],
          {
            cwd: root,
            stdinText: templateContent,
            stdout: (c) => { out += c; },
            stderr: (c) => { err += c; },
          }
        );
        expect(exitStdin, rel).toBe(0);
        expect(err, rel).toBe("");
        expect(JSON.parse(out).summary.offense_count, rel).toBe(0);
      }
    });
  });
});
