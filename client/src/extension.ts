import path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";

let client: LanguageClient | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const serverModule = context.asAbsolutePath(
    path.join("dist", "server", "server.js")
  );

  const serverOptions: ServerOptions = {
    run: {
      module: serverModule,
      transport: TransportKind.ipc,
    },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ["--nolazy", "--inspect=6009"] },
    },
  };

  const configWatcher = vscode.workspace.createFileSystemWatcher(
    "**/{.prismcop*.yml,.prismcop*.yaml,.rubocop*.yml,.rubocop*.yaml,.ruby-version,.tool-versions,Gemfile,Gemfile.lock}"
  );
  context.subscriptions.push(configWatcher);

  const rubyFileWatcher = vscode.workspace.createFileSystemWatcher("**/*.rb");
  context.subscriptions.push(rubyFileWatcher);

  const outputChannel = vscode.window.createOutputChannel("PrismCop");
  context.subscriptions.push(outputChannel);

  // Live Status Bar indicator showing active Ruby file's PrismCop diagnostic status
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.command = "workbench.actions.view.problems";
  context.subscriptions.push(statusBarItem);

  const updateStatusBar = (): void => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== "ruby") {
      statusBarItem.hide();
      return;
    }

    const diagnostics = vscode.languages
      .getDiagnostics(editor.document.uri)
      .filter((d) => d.source === "PrismCop");

    const count = diagnostics.length;
    if (count === 0) {
      statusBarItem.text = "PrismCop: ✓";
      statusBarItem.tooltip = "PrismCop: No offenses detected";
    } else {
      let errors = 0;
      let warnings = 0;
      let infos = 0;
      for (const diag of diagnostics) {
        if (diag.severity === vscode.DiagnosticSeverity.Error) errors++;
        else if (diag.severity === vscode.DiagnosticSeverity.Warning) warnings++;
        else infos++;
      }
      statusBarItem.text = `PrismCop: ⚠ ${count}`;
      const parts: string[] = [];
      if (errors > 0) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
      if (warnings > 0)
        parts.push(`${warnings} warning${warnings === 1 ? "" : "s"}`);
      if (infos > 0)
        parts.push(`${infos} convention${infos === 1 ? "" : "s"}`);
      statusBarItem.tooltip = `PrismCop: ${parts.join(", ")} (click to open Problems)`;
    }

    statusBarItem.show();
  };

  context.subscriptions.push(
    vscode.languages.onDidChangeDiagnostics((event) => {
      const activeUri = vscode.window.activeTextEditor?.document.uri;
      if (
        !activeUri ||
        event.uris.some((u) => u.toString() === activeUri.toString())
      ) {
        updateStatusBar();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar()),
    vscode.workspace.onDidSaveTextDocument(() => updateStatusBar()),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (
        vscode.window.activeTextEditor &&
        event.document.uri.toString() ===
          vscode.window.activeTextEditor.document.uri.toString()
      ) {
        updateStatusBar();
      }
    })
  );

  updateStatusBar();

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: "file", language: "ruby" },
      { scheme: "untitled", language: "ruby" },
    ],
    outputChannel,
    initializationOptions: {
      storagePath: context.globalStorageUri?.fsPath,
    },
    synchronize: {
      configurationSection: "prismcop",
      fileEvents: [configWatcher, rubyFileWatcher],
    },
  };

  const createClient = (): LanguageClient =>
    new LanguageClient(
      "prismcop",
      "PrismCop Ruby Linter",
      serverOptions,
      clientOptions
    );

  const initialClient = createClient();
  client = initialClient;

  let startPromise: Promise<void> | undefined = initialClient
    .start()
    .catch((err: unknown) => {
      if (client === initialClient) {
        client = undefined;
      }
      void initialClient.dispose().catch(() => {});
      const detail = err instanceof Error ? err.message : String(err);
      outputChannel.appendLine(`Failed to start PrismCop server: ${detail}`);
      void vscode.window.showErrorMessage(
        `PrismCop language server failed to start: ${detail}`
      );
    });

  let restarting = false;
  const restartCommand = vscode.commands.registerCommand(
    "prismcop.restartServer",
    async () => {
      if (restarting) return;
      restarting = true;
      let nextClient: LanguageClient | undefined;
      try {
        outputChannel.appendLine("Restarting PrismCop language server...");
        if (startPromise) {
          await startPromise.catch(() => {});
          startPromise = undefined;
        }
        const prev = client;
        client = undefined;
        if (prev) {
          try {
            await prev.dispose();
          } catch {
            // Ignore stop/dispose errors when recovering from an unhealthy client
          }
        }
        nextClient = createClient();
        await nextClient.start();
        client = nextClient;
        updateStatusBar();
        void vscode.window.showInformationMessage(
          "PrismCop language server restarted."
        );
      } catch (err: unknown) {
        if (nextClient) {
          await nextClient.dispose().catch(() => {});
        }
        const detail = err instanceof Error ? err.message : String(err);
        outputChannel.appendLine(
          `Failed to restart PrismCop server: ${detail}`
        );
        void vscode.window.showErrorMessage(
          `Failed to restart PrismCop language server: ${detail}`
        );
      } finally {
        restarting = false;
      }
    }
  );
  context.subscriptions.push(restartCommand);

  const rebuildIndexCommand = vscode.commands.registerCommand(
    "prismcop.rebuildIndex",
    async () => {
      if (restarting) {
        void vscode.window.showWarningMessage(
          "PrismCop language server is currently restarting."
        );
        return;
      }
      try {
        const pendingStart = startPromise;
        if (pendingStart) {
          await pendingStart.catch(() => {});
          if (startPromise === pendingStart) {
            startPromise = undefined;
          }
        }
        if (restarting) {
          void vscode.window.showWarningMessage(
            "PrismCop language server is currently restarting."
          );
          return;
        }
        if (!client) {
          void vscode.window.showWarningMessage(
            "PrismCop language server is not running. Try PrismCop: Restart Server."
          );
          return;
        }
        outputChannel.appendLine("Rebuilding PrismCop symbol index...");
        const stats = await client.sendRequest<{
          projectsIndexed?: number;
          filesIndexed?: number;
        }>("prismcop/rebuildIndex");
        const fileCount = stats?.filesIndexed ?? 0;
        const projCount = stats?.projectsIndexed ?? 0;
        void vscode.window.showInformationMessage(
          `PrismCop: Rebuilt symbol index (${fileCount} file${fileCount === 1 ? "" : "s"} across ${projCount} project${projCount === 1 ? "" : "s"}).`
        );
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        outputChannel.appendLine(
          `Failed to rebuild PrismCop symbol index: ${detail}`
        );
        void vscode.window.showErrorMessage(
          `Failed to rebuild PrismCop symbol index: ${detail}`
        );
      }
    }
  );
  context.subscriptions.push(rebuildIndexCommand);
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) return undefined;
  const prev = client;
  client = undefined;
  return prev.dispose();
}
