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
