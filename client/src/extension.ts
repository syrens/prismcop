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
    "**/{.prismcop.yml,.rubocop.yml,.rubocop_todo.yml,.ruby-version,.tool-versions,Gemfile,Gemfile.lock}"
  );
  context.subscriptions.push(configWatcher);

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
    synchronize: {
      configurationSection: "prismcop",
      fileEvents: configWatcher,
    },
  };

  client = new LanguageClient(
    "prismcop",
    "PrismCop Ruby Linter",
    serverOptions,
    clientOptions
  );

  client.start().catch((err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    outputChannel.appendLine(`Failed to start PrismCop server: ${detail}`);
    void vscode.window.showErrorMessage(
      `PrismCop language server failed to start: ${detail}`
    );
  });
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) return undefined;
  const stopping = client.stop();
  client = undefined;
  return stopping;
}
