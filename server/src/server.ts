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
import { getPrismParser, getPrismParserSync } from "./parser.js";
import {
  isWatchedConfigFile,
  type PrismCopSettings,
  WorkspaceManager,
} from "./workspaceManager.js";

const DEFAULT_DEBOUNCE_MS = 50;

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

  const includeUnsafe =
    typeof obj["fixAll.includeUnsafe"] === "boolean"
      ? obj["fixAll.includeUnsafe"]
      : typeof fixAllObj?.["includeUnsafe"] === "boolean"
        ? fixAllObj["includeUnsafe"]
        : false;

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
        codeActionProvider: {
          codeActionKinds: [
            CodeActionKind.QuickFix,
            CodeActionKind.SourceFixAll,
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
        } catch {
          // Ignore if client fails to return folders
        }
      });
    }

    await refreshSettingsFromClient();
    revalidateAllOpenDocuments();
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
  });

  connection.onDidChangeWatchedFiles((params) => {
    let invalidated = false;
    for (const event of params.changes) {
      if (isWatchedConfigFile(event.uri)) {
        workspaceManager.invalidateConfigForUri(event.uri);
        invalidated = true;
      }
    }
    if (invalidated) {
      revalidateAllOpenDocuments();
    }
  });

  documents.onDidOpen((event) => {
    scheduleValidation(event.document, true);
  });

  documents.onDidChangeContent((event) => {
    scheduleValidation(event.document, false);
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
    });
  }

  documents.onDidClose((event) => {
    const uri = event.document.uri;
    cancelPendingValidation(uri);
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

  function dispose(): void {
    for (const timer of pendingTimers.values()) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
  }

  connection.onShutdown(() => {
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
