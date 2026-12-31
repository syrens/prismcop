import path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";

const NON_RUBY_TEMPLATE_EXT_RE = /\.(?:erb|rhtml|rxml|haml|slim|liquid)$/i;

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
  statusBarItem.command = "prismcop.showMenu";
  statusBarItem.tooltip = "PrismCop — Click for quick actions";
  context.subscriptions.push(statusBarItem);

  const updateStatusBar = (): void => {
    const editor = vscode.window.activeTextEditor;
    if (
      !editor ||
      editor.document.languageId !== "ruby" ||
      NON_RUBY_TEMPLATE_EXT_RE.test(editor.document.fileName.trim())
    ) {
      statusBarItem.hide();
      return;
    }

    const diagnostics = vscode.languages
      .getDiagnostics(editor.document.uri)
      .filter((d) => d.source === "PrismCop");

    const count = diagnostics.length;
    if (count === 0) {
      statusBarItem.text = "PrismCop: ✓";
      statusBarItem.tooltip =
        "PrismCop: No offenses detected — Click for quick actions";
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
      statusBarItem.tooltip = `PrismCop: ${parts.join(", ")} — Click for quick actions`;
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

  const generateTodoCommand = vscode.commands.registerCommand(
    "prismcop.generateTodo",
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
        let targetUri: string | undefined;
        const activeUri = vscode.window.activeTextEditor?.document.uri;
        const activeFolder =
          activeUri && activeUri.scheme === "file"
            ? vscode.workspace.getWorkspaceFolder(activeUri)
            : undefined;
        const workspaceFolders = vscode.workspace.workspaceFolders ?? [];

        if (activeFolder && activeUri) {
          targetUri = activeUri.toString();
        } else if (workspaceFolders.length > 1) {
          const pickedFolder = await vscode.window.showWorkspaceFolderPick({
            placeHolder:
              "Select a workspace folder to generate .prismcop_todo.yml baseline",
          });
          if (!pickedFolder) {
            return;
          }
          targetUri = pickedFolder.uri.toString();
        } else if (activeUri && activeUri.scheme === "file") {
          targetUri = activeUri.toString();
        } else if (workspaceFolders.length === 1) {
          targetUri = workspaceFolders[0]!.uri.toString();
        }

        const params = targetUri ? { uri: targetUri } : {};

        outputChannel.appendLine("Generating .prismcop_todo.yml baseline...");
        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "PrismCop: Generating .prismcop_todo.yml baseline...",
            cancellable: false,
          },
          () =>
            client!.sendRequest<{
              offenseCount?: number;
              copCount?: number;
              fileCount?: number;
              syntaxErrorCount?: number;
              wireStatus?: string;
              manualInstruction?: string;
            }>("prismcop/generateTodo", params)
        );

        const offenseCount = result?.offenseCount ?? 0;
        const copCount = result?.copCount ?? 0;
        const syntaxErrors = result?.syntaxErrorCount ?? 0;
        let summary = `PrismCop: Created .prismcop_todo.yml (${offenseCount} offense${offenseCount === 1 ? "" : "s"} silenced across ${copCount} cop${copCount === 1 ? "" : "s"}).`;
        if (result?.wireStatus === "manual" && result.manualInstruction) {
          summary += ` ${result.manualInstruction}`;
        }
        if (syntaxErrors > 0) {
          summary += ` (${syntaxErrors} Lint/Syntax error${syntaxErrors === 1 ? "" : "s"} left unsilenced.)`;
          void vscode.window.showWarningMessage(summary);
        } else if (result?.wireStatus === "manual") {
          void vscode.window.showWarningMessage(summary);
        } else {
          void vscode.window.showInformationMessage(summary);
        }
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        outputChannel.appendLine(
          `Failed to generate .prismcop_todo.yml baseline: ${detail}`
        );
        void vscode.window.showErrorMessage(
          `Failed to generate .prismcop_todo.yml baseline: ${detail}`
        );
      }
    }
  );
  context.subscriptions.push(generateTodoCommand);

  const showEffectiveConfigCommand = vscode.commands.registerCommand(
    "prismcop.showEffectiveConfig",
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
        let targetUri: string | undefined;
        const activeUri = vscode.window.activeTextEditor?.document.uri;
        const activeFolder =
          activeUri && activeUri.scheme === "file"
            ? vscode.workspace.getWorkspaceFolder(activeUri)
            : undefined;
        const workspaceFolders = vscode.workspace.workspaceFolders ?? [];

        if (activeFolder && activeUri) {
          targetUri = activeUri.toString();
        } else if (workspaceFolders.length > 1) {
          const pickedFolder = await vscode.window.showWorkspaceFolderPick({
            placeHolder:
              "Select a workspace folder to inspect effective PrismCop config",
          });
          if (!pickedFolder) {
            return;
          }
          targetUri = pickedFolder.uri.toString();
        } else if (activeUri && activeUri.scheme === "file") {
          targetUri = activeUri.toString();
        } else if (workspaceFolders.length === 1) {
          targetUri = workspaceFolders[0]!.uri.toString();
        }

        const params = targetUri ? { uri: targetUri } : {};
        const report = await client.sendRequest<{
          formatted?: string;
        }>("prismcop/effectiveConfig", params);
        if (report?.formatted) {
          outputChannel.appendLine(report.formatted);
          outputChannel.show(true);
        } else {
          void vscode.window.showWarningMessage(
            "PrismCop: No effective configuration report was returned."
          );
        }
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        outputChannel.appendLine(
          `Failed to inspect effective PrismCop config: ${detail}`
        );
        void vscode.window.showErrorMessage(
          `Failed to inspect effective PrismCop config: ${detail}`
        );
      }
    }
  );
  context.subscriptions.push(showEffectiveConfigCommand);

  const showMenuCommand = vscode.commands.registerCommand(
    "prismcop.showMenu",
    async () => {
      const activeUri = vscode.window.activeTextEditor?.document.uri;
      const cfg = vscode.workspace.getConfiguration("prismcop", activeUri);
      const lintMode = cfg.get<boolean>("lintMode", false);
      const navEnabled = cfg.get<boolean>("navigation.enabled", true);

      interface MenuPickItem extends vscode.QuickPickItem {
        actionId:
          | "fixAll"
          | "generateTodo"
          | "showEffectiveConfig"
          | "toggleLintMode"
          | "toggleNavigation"
          | "rebuildIndex"
          | "restartServer"
          | "openSettings"
          | "showOutput";
      }

      const items: MenuPickItem[] = [
        {
          label: "$(sparkle) Run Safe Auto-Fix on Current File",
          description: "source.fixAll",
          actionId: "fixAll",
        },
        {
          label: "$(checklist) Generate .prismcop_todo.yml Baseline",
          description: "Silence existing offenses for gradual adoption",
          actionId: "generateTodo",
        },
        {
          label: "$(info) Show Effective Config",
          description: "Inspect detected versions, config chain, and index stats",
          actionId: "showEffectiveConfig",
        },
        {
          label: `$(filter) Toggle Lint Mode (Currently: ${lintMode ? "ON" : "OFF"})`,
          description: lintMode
            ? "Lint/* + Security/* only"
            : "Full 86-cop suite",
          actionId: "toggleLintMode",
        },
        {
          label: `$(compass) Toggle Code Navigation (Currently: ${navEnabled ? "ON" : "OFF"})`,
          description: navEnabled
            ? "Definition, Hover, References, Rename"
            : "Disabled (dual-LSP mode)",
          actionId: "toggleNavigation",
        },
        {
          label: "$(database) Rebuild Symbol Index",
          description: "Clear disk cache and re-index workspace",
          actionId: "rebuildIndex",
        },
        {
          label: "$(refresh) Restart Language Server",
          description: "Restart PrismCop LSP process",
          actionId: "restartServer",
        },
        {
          label: "$(gear) Open PrismCop Settings",
          description: "@ext:syrens.prismcop",
          actionId: "openSettings",
        },
        {
          label: "$(output) Show PrismCop Output Log",
          description: "Inspect LSP logs and timing",
          actionId: "showOutput",
        },
      ];

      const picked = await vscode.window.showQuickPick(items, {
        title: "PrismCop Quick Actions",
        placeHolder: "Select a PrismCop action...",
      });
      if (!picked) return;

      const resolveConfigTarget = (
        settingKey: string
      ): vscode.ConfigurationTarget => {
        const inspected = cfg.inspect<boolean>(settingKey);
        const hasFolder =
          activeUri !== undefined &&
          vscode.workspace.getWorkspaceFolder(activeUri) !== undefined;
        if (inspected?.workspaceFolderValue !== undefined && hasFolder) {
          return vscode.ConfigurationTarget.WorkspaceFolder;
        }
        if (
          inspected?.workspaceValue !== undefined ||
          (vscode.workspace.workspaceFolders &&
            vscode.workspace.workspaceFolders.length > 0)
        ) {
          return vscode.ConfigurationTarget.Workspace;
        }
        return vscode.ConfigurationTarget.Global;
      };

      switch (picked.actionId) {
        case "fixAll": {
          const editor = vscode.window.activeTextEditor;
          if (
            !editor ||
            editor.document.languageId !== "ruby" ||
            NON_RUBY_TEMPLATE_EXT_RE.test(editor.document.fileName.trim())
          ) {
            void vscode.window.showWarningMessage(
              "PrismCop: Open a Ruby file to run Safe Auto-Fix."
            );
            break;
          }
          await vscode.commands.executeCommand("editor.action.sourceAction", {
            kind: "source.fixAll",
            apply: "first",
          });
          break;
        }
        case "generateTodo":
          await vscode.commands.executeCommand("prismcop.generateTodo");
          break;
        case "showEffectiveConfig":
          await vscode.commands.executeCommand("prismcop.showEffectiveConfig");
          break;
        case "toggleLintMode":
          try {
            await cfg.update(
              "lintMode",
              !lintMode,
              resolveConfigTarget("lintMode")
            );
            void vscode.window.showInformationMessage(
              `PrismCop: Lint Mode ${!lintMode ? "enabled (Lint/* + Security/* only)" : "disabled (full 86-cop suite)"}.`
            );
          } catch (err: unknown) {
            const detail = err instanceof Error ? err.message : String(err);
            void vscode.window.showErrorMessage(
              `PrismCop: Failed to update lintMode setting: ${detail}`
            );
          }
          break;
        case "toggleNavigation":
          try {
            await cfg.update(
              "navigation.enabled",
              !navEnabled,
              resolveConfigTarget("navigation.enabled")
            );
            void vscode.window.showInformationMessage(
              `PrismCop: Code Navigation ${!navEnabled ? "enabled" : "disabled"}.`
            );
          } catch (err: unknown) {
            const detail = err instanceof Error ? err.message : String(err);
            void vscode.window.showErrorMessage(
              `PrismCop: Failed to update navigation.enabled setting: ${detail}`
            );
          }
          break;
        case "rebuildIndex":
          await vscode.commands.executeCommand("prismcop.rebuildIndex");
          break;
        case "restartServer":
          await vscode.commands.executeCommand("prismcop.restartServer");
          break;
        case "openSettings":
          await vscode.commands.executeCommand(
            "workbench.action.openSettings",
            "@ext:syrens.prismcop"
          );
          break;
        case "showOutput":
          outputChannel.show(true);
          break;
      }
    }
  );
  context.subscriptions.push(showMenuCommand);
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) return undefined;
  const prev = client;
  client = undefined;
  return prev.dispose();
}
