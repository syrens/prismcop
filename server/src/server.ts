import {
  CodeActionKind,
  type Connection,
  createConnection,
  type InitializeParams,
  type InitializeResult,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { normalizePathKey } from "./config.js";
import {
  DEFAULT_NAVIGATION_INDEX_TESTS,
  DEFAULT_NAVIGATION_MAX_FILES,
} from "./navigation/types.js";
import { getPrismParser, getPrismParserSync } from "./parser.js";
import {
  isVirtualUri,
  isWatchedConfigFile,
  type PrismCopSettings,
  uriToFilePath,
  WorkspaceManager,
} from "./workspaceManager.js";

const DEFAULT_DEBOUNCE_MS = 50;
const INDEX_DEBOUNCE_MS = 500;

export interface ServerRegistrationOptions {
  debounceMs?: number;
  workspaceManager?: WorkspaceManager;
}

function parseRawPrismCopSettings(raw: unknown): Partial<PrismCopSettings> {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const fixAllObj =
    obj["fixAll"] && typeof obj["fixAll"] === "object"
      ? (obj["fixAll"] as Record<string, unknown>)
      : undefined;
  const navObj =
    obj["navigation"] && typeof obj["navigation"] === "object"
      ? (obj["navigation"] as Record<string, unknown>)
      : undefined;
  const navHoverObj =
    navObj?.["hover"] && typeof navObj["hover"] === "object"
      ? (navObj["hover"] as Record<string, unknown>)
      : undefined;

  const includeUnsafe =
    typeof obj["fixAll.includeUnsafe"] === "boolean"
      ? obj["fixAll.includeUnsafe"]
      : typeof fixAllObj?.["includeUnsafe"] === "boolean"
        ? fixAllObj["includeUnsafe"]
        : false;

  const navigationEnabled =
    typeof obj["navigation.enabled"] === "boolean"
      ? obj["navigation.enabled"]
      : typeof navObj?.["enabled"] === "boolean"
        ? navObj["enabled"]
        : true;

  const navigationHoverEnabled =
    typeof obj["navigation.hover.enabled"] === "boolean"
      ? obj["navigation.hover.enabled"]
      : typeof navObj?.["hover.enabled"] === "boolean"
        ? navObj["hover.enabled"]
        : typeof navHoverObj?.["enabled"] === "boolean"
          ? navHoverObj["enabled"]
          : true;

  const rawMaxFiles =
    typeof obj["navigation.maxFiles"] === "number"
      ? obj["navigation.maxFiles"]
      : typeof navObj?.["maxFiles"] === "number"
        ? navObj["maxFiles"]
        : DEFAULT_NAVIGATION_MAX_FILES;
  const navigationMaxFiles =
    Number.isFinite(rawMaxFiles) && rawMaxFiles >= 1
      ? Math.floor(rawMaxFiles)
      : DEFAULT_NAVIGATION_MAX_FILES;

  const navigationIndexTests =
    typeof obj["navigation.indexTests"] === "boolean"
      ? obj["navigation.indexTests"]
      : typeof navObj?.["indexTests"] === "boolean"
        ? navObj["indexTests"]
        : DEFAULT_NAVIGATION_INDEX_TESTS;

  return {
    enable: typeof obj["enable"] === "boolean" ? obj["enable"] : true,
    autocorrect:
      typeof obj["autocorrect"] === "boolean" ? obj["autocorrect"] : true,
    safeAutocorrect:
      typeof obj["safeAutocorrect"] === "boolean"
        ? obj["safeAutocorrect"]
        : true,
    lintMode: typeof obj["lintMode"] === "boolean" ? obj["lintMode"] : false,
    targetRubyVersion:
      typeof obj["targetRubyVersion"] === "string" ||
      typeof obj["targetRubyVersion"] === "number"
        ? obj["targetRubyVersion"]
        : null,
    targetRailsVersion:
      typeof obj["targetRailsVersion"] === "string" ||
      typeof obj["targetRailsVersion"] === "number"
        ? obj["targetRailsVersion"]
        : null,
    fixAllIncludeUnsafe: includeUnsafe,
    configPath:
      typeof obj["configPath"] === "string" && obj["configPath"].trim().length > 0
        ? obj["configPath"].trim()
        : null,
    navigationEnabled,
    navigationHoverEnabled,
    navigationMaxFiles,
    navigationIndexTests,
  };
}

/**
 * Wires all PrismCop LSP lifecycle, configuration, file-watcher, debounced
 * validation, and version-checked CodeAction handlers onto `connection`.
 */
export function registerServerHandlers(
  connection: Connection,
  documents: TextDocuments<TextDocument>,
  options: ServerRegistrationOptions = {}
): { workspaceManager: WorkspaceManager; dispose: () => void } {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const workspaceManager =
    options.workspaceManager ??
    new WorkspaceManager(undefined, {
      onWarning: (message) => {
        connection.window.showWarningMessage(message);
      },
      onRuleError: (ruleCode, err) => {
        connection.console.error(
          `PrismCop rule ${ruleCode} threw an unexpected error: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      },
    });

  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingIndexTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let workspaceFolderUris: string[] = [];
  let hasWorkspaceFolderCapability = false;
  let hasConfigurationCapability = false;
  let hasShownPrismLoadError = false;

  function notifyPrismFailureOnce(err: unknown): void {
    if (hasShownPrismLoadError) return;
    hasShownPrismLoadError = true;
    const detail = err instanceof Error ? err.message : String(err);
    connection.window.showErrorMessage(
      `PrismCop failed to initialize @ruby/prism WASM parser: ${detail}`
    );
  }

  function cancelPendingValidation(uri: string): void {
    const timer = pendingTimers.get(uri);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingTimers.delete(uri);
    }
  }

  function cancelPendingIndex(uri: string): void {
    const timer = pendingIndexTimers.get(uri);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingIndexTimers.delete(uri);
    }
  }

  function scheduleIndexUpdate(doc: TextDocument, immediate = false): void {
    const uri = doc.uri;
    cancelPendingIndex(uri);

    const runIndex = (target: TextDocument): void => {
      void workspaceManager
        .indexOpenDocument(target.uri, {
          version: target.version,
          text: target.getText(),
        })
        .catch(() => {
          // Non-fatal: background index update must never disrupt editing
        });
    };

    if (immediate) {
      runIndex(doc);
      return;
    }

    const timer = setTimeout(() => {
      pendingIndexTimers.delete(uri);
      const current = documents.get(uri);
      if (current) {
        runIndex(current);
      }
    }, INDEX_DEBOUNCE_MS);
    pendingIndexTimers.set(uri, timer);
  }

  /**
   * Flushes any debounced open-document index updates before resolving
   * hover or definition so cross-file symbol line numbers stay exact (M2).
   */
  async function flushPendingIndexUpdates(): Promise<void> {
    if (pendingIndexTimers.size === 0) return;
    const uris = [...pendingIndexTimers.keys()];
    for (const uri of uris) {
      cancelPendingIndex(uri);
    }
    const updates: Promise<void>[] = [];
    for (const uri of uris) {
      const current = documents.get(uri);
      if (!current) continue;
      updates.push(
        workspaceManager
          .indexOpenDocument(current.uri, {
            version: current.version,
            text: current.getText(),
          })
          .catch(() => {})
      );
    }
    if (updates.length > 0) {
      await Promise.all(updates);
    }
  }

  function findOpenDocumentText(
    targetUri: string,
    targetFilePath: string
  ): string | undefined {
    const direct = documents.get(targetUri);
    if (direct) return direct.getText();
    const targetKey = normalizePathKey(targetFilePath);
    for (const d of documents.all()) {
      if (
        !isVirtualUri(d.uri) &&
        normalizePathKey(uriToFilePath(d.uri)) === targetKey
      ) {
        return d.getText();
      }
    }
    return undefined;
  }

  async function runValidation(doc: TextDocument): Promise<void> {
    const uri = doc.uri;
    const targetVersion = doc.version;
    const text = doc.getText();

    try {
      const computed = await workspaceManager.lintDocument(uri, text);
      hasShownPrismLoadError = false;

      const current = documents.get(uri);
      // Do not populate FixerStore or publish diagnostics if closed or edited while awaiting WASM
      if (!current || current.version !== targetVersion) {
        return;
      }

      const diagnostics = workspaceManager.commitValidation(
        uri,
        targetVersion,
        computed
      );
      connection.sendDiagnostics({
        uri,
        version: targetVersion,
        diagnostics,
      });
    } catch (err) {
      workspaceManager.clearDocument(uri);
      if (!getPrismParserSync()) {
        notifyPrismFailureOnce(err);
      }
      connection.console.error(
        `PrismCop failed to lint ${uri}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  function scheduleValidation(doc: TextDocument, immediate = false): void {
    const uri = doc.uri;
    cancelPendingValidation(uri);

    if (immediate || debounceMs <= 0) {
      void runValidation(doc);
      return;
    }

    const timer = setTimeout(() => {
      pendingTimers.delete(uri);
      const current = documents.get(uri);
      if (current) {
        void runValidation(current);
      }
    }, debounceMs);

    pendingTimers.set(uri, timer);
  }

  function revalidateAllOpenDocuments(): void {
    for (const doc of documents.all()) {
      scheduleValidation(doc, true);
    }
  }

  async function refreshSettingsFromClient(): Promise<void> {
    if (!hasConfigurationCapability) return;
    try {
      const globalConfig = await connection.workspace.getConfiguration(
        "prismcop"
      );
      workspaceManager.updateSettings(parseRawPrismCopSettings(globalConfig));
      workspaceManager.clearFolderSettings();

      for (const folderUri of workspaceFolderUris) {
        const scopedConfig = await connection.workspace.getConfiguration({
          scopeUri: folderUri,
          section: "prismcop",
        });
        workspaceManager.setFolderSettings(
          folderUri,
          parseRawPrismCopSettings(scopedConfig)
        );
      }
    } catch {
      // Ignore configuration read errors if client does not support pull config
    }
  }

  connection.onInitialize((params: InitializeParams): InitializeResult => {
    hasConfigurationCapability = Boolean(
      params.capabilities.workspace?.configuration
    );
    hasWorkspaceFolderCapability = Boolean(
      params.capabilities.workspace?.workspaceFolders
    );

    if (params.workspaceFolders && params.workspaceFolders.length > 0) {
      workspaceFolderUris = params.workspaceFolders.map((f) => f.uri);
    } else if (params.rootUri) {
      workspaceFolderUris = [params.rootUri];
    } else if (params.rootPath) {
      workspaceFolderUris = [params.rootPath];
    } else {
      workspaceFolderUris = [];
    }
    workspaceManager.setWorkspaceFolders(workspaceFolderUris);

    const initOpts = params.initializationOptions as
      | { storagePath?: unknown }
      | undefined;
    if (
      initOpts &&
      typeof initOpts.storagePath === "string" &&
      initOpts.storagePath.trim().length > 0
    ) {
      workspaceManager.setStoragePath(initOpts.storagePath.trim());
    }

    const result: InitializeResult = {
      capabilities: {
        textDocumentSync: {
          openClose: true,
          change: TextDocumentSyncKind.Incremental,
          willSaveWaitUntil: true,
          save: { includeText: false },
        },
        documentFormattingProvider: true,
        documentSymbolProvider: true,
        definitionProvider: true,
        hoverProvider: true,
        referencesProvider: true,
        renameProvider: {
          prepareProvider: true,
        },
        workspaceSymbolProvider: true,
        codeActionProvider: {
          codeActionKinds: [
            CodeActionKind.QuickFix,
            CodeActionKind.SourceFixAll,
            CodeActionKind.RefactorRewrite,
          ],
        },
      },
    };

    if (hasWorkspaceFolderCapability) {
      result.capabilities.workspace = {
        workspaceFolders: {
          supported: true,
          changeNotifications: true,
        },
      };
    }

    return result;
  });

  connection.onInitialized(async () => {
    if (hasWorkspaceFolderCapability) {
      connection.workspace.onDidChangeWorkspaceFolders(async () => {
        try {
          const folders = await connection.workspace.getWorkspaceFolders();
          workspaceFolderUris = (folders ?? []).map((f) => f.uri);
          workspaceManager.setWorkspaceFolders(workspaceFolderUris);
          await refreshSettingsFromClient();
          revalidateAllOpenDocuments();
          workspaceManager.triggerBackgroundIndexForWorkspaceFolders();
        } catch {
          // Ignore if client fails to return folders
        }
      });
    }

    await refreshSettingsFromClient();
    revalidateAllOpenDocuments();
    workspaceManager.triggerBackgroundIndexForWorkspaceFolders();
  });

  connection.onDidChangeConfiguration(async (change) => {
    if (hasConfigurationCapability) {
      await refreshSettingsFromClient();
    } else {
      const settings = change.settings?.prismcop;
      if (settings && typeof settings === "object") {
        workspaceManager.updateSettings(parseRawPrismCopSettings(settings));
      } else {
        workspaceManager.invalidateConfigForUri();
      }
    }
    revalidateAllOpenDocuments();
    workspaceManager.pruneExcludedIndexedFiles();
    workspaceManager.triggerBackgroundIndexForWorkspaceFolders();
    for (const doc of documents.all()) {
      scheduleIndexUpdate(doc, true);
    }
  });

  connection.onDidChangeWatchedFiles((params) => {
    let invalidated = false;
    for (const event of params.changes) {
      if (isWatchedConfigFile(event.uri)) {
        workspaceManager.invalidateConfigForUri(event.uri);
        invalidated = true;
      } else {
        const isOpen = documents.get(event.uri) !== undefined;
        workspaceManager.queueWatchedRubyFileChange(
          event.uri,
          event.type,
          isOpen
        );
      }
    }
    if (invalidated) {
      workspaceManager.pruneExcludedIndexedFiles();
      revalidateAllOpenDocuments();
      workspaceManager.triggerBackgroundIndexForWorkspaceFolders();
    }
  });

  documents.onDidOpen((event) => {
    scheduleValidation(event.document, true);
    scheduleIndexUpdate(event.document, true);
  });

  documents.onDidChangeContent((event) => {
    workspaceManager.notifyUserActivity();
    scheduleValidation(event.document, false);
    scheduleIndexUpdate(event.document, false);
  });

  if (typeof documents.onWillSaveWaitUntil === "function") {
    documents.onWillSaveWaitUntil(async (event) => {
      const doc = event.document;
      try {
        const edits = await workspaceManager.getWillSaveEdits(
          doc.uri,
          doc.getText()
        );
        hasShownPrismLoadError = false;
        return edits;
      } catch (err) {
        if (!getPrismParserSync()) {
          notifyPrismFailureOnce(err);
        }
        connection.console.error(
          `PrismCop failed to auto-correct ${doc.uri} on save: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return [];
      }
    });
  }

  if (typeof documents.onDidSave === "function") {
    documents.onDidSave((event) => {
      scheduleValidation(event.document, true);
      cancelPendingIndex(event.document.uri);
      void workspaceManager
        .indexSavedDocument(event.document.uri, {
          version: event.document.version,
          text: event.document.getText(),
        })
        .catch(() => {});
    });
  }

  documents.onDidClose((event) => {
    const uri = event.document.uri;
    cancelPendingValidation(uri);
    cancelPendingIndex(uri);
    workspaceManager.clearDocument(uri);
    connection.sendDiagnostics({ uri, diagnostics: [] });
  });

  connection.onCodeAction(async (params) => {
    const uri = params.textDocument.uri;
    const doc = documents.get(uri);
    if (!doc) {
      workspaceManager.clearDocument(uri);
      return [];
    }

    if (
      !workspaceManager.hasDocumentVersion(uri, doc.version) &&
      !getPrismParserSync()
    ) {
      try {
        await getPrismParser();
        hasShownPrismLoadError = false;
      } catch (err) {
        workspaceManager.clearDocument(uri);
        notifyPrismFailureOnce(err);
        return [];
      }
    }

    const latestDoc = documents.get(uri);
    if (!latestDoc) {
      workspaceManager.clearDocument(uri);
      return [];
    }

    return workspaceManager.getCodeActions(
      uri,
      params.range,
      params.context.only,
      { version: latestDoc.version, text: latestDoc.getText() }
    );
  });

  if (typeof connection.onDocumentFormatting === "function") {
    connection.onDocumentFormatting(async (params) => {
      const uri = params.textDocument.uri;
      const doc = documents.get(uri);
      if (!doc) return [];

      try {
        const edits = await workspaceManager.formatDocument(uri, doc.getText());
        hasShownPrismLoadError = false;
        return edits;
      } catch (err) {
        if (!getPrismParserSync()) {
          notifyPrismFailureOnce(err);
        }
        connection.console.error(
          `PrismCop failed to format ${uri}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return [];
      }
    });
  }

  connection.onDocumentSymbol(async (params) => {
    const uri = params.textDocument.uri;
    const doc = documents.get(uri);
    if (!doc) return [];

    try {
      const symbols = await workspaceManager.getDocumentSymbols(uri, {
        version: doc.version,
        text: doc.getText(),
      });
      hasShownPrismLoadError = false;
      return symbols;
    } catch (err) {
      if (!getPrismParserSync()) {
        notifyPrismFailureOnce(err);
      }
      connection.console.error(
        `PrismCop failed to build document symbols for ${uri}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return [];
    }
  });

  if (typeof connection.onDefinition === "function") {
    connection.onDefinition(async (params) => {
      const uri = params.textDocument.uri;
      const doc = documents.get(uri);
      if (!doc) return null;
      workspaceManager.notifyUserActivity();
      try {
        await flushPendingIndexUpdates();
        const latestDoc = documents.get(uri) ?? doc;
        const result = await workspaceManager.getDefinition(
          uri,
          params.position,
          { version: latestDoc.version, text: latestDoc.getText() },
          findOpenDocumentText
        );
        hasShownPrismLoadError = false;
        return result;
      } catch (err) {
        connection.console.error(
          `PrismCop failed to resolve definition for ${uri}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return null;
      }
    });
  }

  if (typeof connection.onHover === "function") {
    connection.onHover(async (params) => {
      const uri = params.textDocument.uri;
      const doc = documents.get(uri);
      if (!doc) return null;
      workspaceManager.notifyUserActivity();
      try {
        await flushPendingIndexUpdates();
        const latestDoc = documents.get(uri) ?? doc;
        const result = await workspaceManager.getHover(
          uri,
          params.position,
          { version: latestDoc.version, text: latestDoc.getText() },
          findOpenDocumentText
        );
        hasShownPrismLoadError = false;
        return result;
      } catch (err) {
        connection.console.error(
          `PrismCop failed to resolve hover for ${uri}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return null;
      }
    });
  }

  if (typeof connection.onReferences === "function") {
    connection.onReferences(async (params) => {
      const uri = params.textDocument.uri;
      const doc = documents.get(uri);
      if (!doc) return [];
      workspaceManager.notifyUserActivity();
      try {
        await flushPendingIndexUpdates();
        const latestDoc = documents.get(uri) ?? doc;
        const result = await workspaceManager.getReferences(
          uri,
          params.position,
          Boolean(params.context?.includeDeclaration),
          { version: latestDoc.version, text: latestDoc.getText() },
          findOpenDocumentText
        );
        hasShownPrismLoadError = false;
        return result;
      } catch (err) {
        connection.console.error(
          `PrismCop failed to find references for ${uri}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return [];
      }
    });
  }

  if (typeof connection.onPrepareRename === "function") {
    connection.onPrepareRename(async (params) => {
      const uri = params.textDocument.uri;
      const doc = documents.get(uri);
      if (!doc) return null;
      workspaceManager.notifyUserActivity();
      try {
        await flushPendingIndexUpdates();
        const latestDoc = documents.get(uri) ?? doc;
        const result = await workspaceManager.prepareRename(
          uri,
          params.position,
          { version: latestDoc.version, text: latestDoc.getText() }
        );
        hasShownPrismLoadError = false;
        return result;
      } catch (err) {
        connection.console.error(
          `PrismCop failed to prepare rename for ${uri}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return null;
      }
    });
  }

  if (typeof connection.onRenameRequest === "function") {
    connection.onRenameRequest(async (params) => {
      const uri = params.textDocument.uri;
      const doc = documents.get(uri);
      if (!doc) return null;
      workspaceManager.notifyUserActivity();
      try {
        await flushPendingIndexUpdates();
        const latestDoc = documents.get(uri) ?? doc;
        const result = await workspaceManager.rename(
          uri,
          params.position,
          params.newName,
          { version: latestDoc.version, text: latestDoc.getText() },
          findOpenDocumentText
        );
        hasShownPrismLoadError = false;
        return result;
      } catch (err) {
        connection.console.error(
          `PrismCop failed to rename symbol for ${uri}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return null;
      }
    });
  }

  if (typeof connection.onWorkspaceSymbol === "function") {
    connection.onWorkspaceSymbol(async (params) => {
      workspaceManager.notifyUserActivity();
      try {
        return await workspaceManager.getWorkspaceSymbols(params.query ?? "");
      } catch (err) {
        connection.console.error(
          `PrismCop failed to search workspace symbols: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return [];
      }
    });
  }

  if (typeof connection.onRequest === "function") {
    connection.onRequest("prismcop/rebuildIndex", async () => {
      const openDocs = documents.all().map((d) => ({
        uri: d.uri,
        version: d.version,
        text: d.getText(),
      }));
      return workspaceManager.rebuildSymbolIndex(openDocs);
    });

    connection.onRequest(
      "prismcop/generateTodo",
      async (params?: { uri?: string }) => {
        const targetUri =
          typeof params?.uri === "string" && params.uri.length > 0
            ? params.uri
            : undefined;
        const result = await workspaceManager.generateTodoBaseline(targetUri);
        revalidateAllOpenDocuments();
        return result;
      }
    );

    connection.onRequest(
      "prismcop/effectiveConfig",
      async (params?: { uri?: string }) => {
        const targetUri =
          typeof params?.uri === "string" && params.uri.length > 0
            ? params.uri
            : undefined;
        return workspaceManager.getEffectiveConfigReport(targetUri);
      }
    );
  }

  function dispose(): void {
    for (const timer of pendingTimers.values()) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    for (const timer of pendingIndexTimers.values()) {
      clearTimeout(timer);
    }
    pendingIndexTimers.clear();
    workspaceManager.dispose();
  }

  connection.onShutdown(async () => {
    await workspaceManager
      .getSymbolIndexManager()
      .flushDiskCache()
      .catch(() => {});
    dispose();
  });

  return { workspaceManager, dispose };
}

export function startServer(): void {
  const connection = createConnection(ProposedFeatures.all);
  const documents = new TextDocuments(TextDocument);
  registerServerHandlers(connection, documents);
  documents.listen(connection);
  connection.listen();
}

if (
  !process.env["VITEST"] &&
  process.env["PRISMCOP_TEST_NO_AUTOSTART"] !== "1"
) {
  startServer();
}
