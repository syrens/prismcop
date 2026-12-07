import { describe, expect, it } from "vitest";
import {
  CodeActionKind,
  DiagnosticSeverity,
  TextDocumentEdit,
} from "vscode-languageserver/node";
import {
  applyFixes,
  FixerStore,
  selectNonOverlappingFixes,
} from "../server/src/fixer.js";
import { SourceMapper } from "../server/src/parser.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import { lintSnippet } from "./helpers.js";

describe("FixerStore (versioned TextDocumentEdits & safe/unsafe tiers)", () => {
  it("separates safe vs unsafe fixes, attaches diagnostics, and emits versioned documentChanges (C1, H1, L4)", async () => {
    const code = [
      "# frozen_string_literal: true",
      "  binding.pry",
      "  puts '🚀 hi'",
      "  data = YAML.load(raw)",
      "",
    ].join("\n");

    const { offenses, parsed } = await lintSnippet(code, {
      rubyVersion: 3.0,
      filePath: "app/models/demo.rb",
      rules: ALL_RULES,
    });

    const uri = "file:///workspace/app/models/demo.rb";
    const store = new FixerStore();
    store.set(uri, 7, parsed.mapper, offenses);

    // Cursor spanning lines 1..2 (safe Lint/Debugger + unsafe Rails/Output)
    const actions = store.buildCodeActions(uri, {
      start: { line: 1, character: 0 },
      end: { line: 2, character: 14 },
    });

    const quickFixes = actions.filter(
      (a) =>
        a.kind === CodeActionKind.QuickFix &&
        a.title.startsWith("PrismCop: Fix ")
    );
    const disableActions = actions.filter(
      (a) =>
        a.kind === CodeActionKind.QuickFix &&
        a.title.startsWith("Disable ")
    );
    const fixAll = actions.find((a) => a.kind === CodeActionKind.SourceFixAll);

    expect(quickFixes).toHaveLength(2);
    expect(disableActions.map((a) => a.title)).toEqual([
      "Disable Lint/Debugger for this line",
      "Disable Rails/Output for this line",
    ]);

    const debuggerFix = quickFixes.find((a) =>
      a.title.includes("Lint/Debugger")
    )!;
    expect(debuggerFix.title).toBe("PrismCop: Fix Lint/Debugger");
    expect(debuggerFix.isPreferred).toBe(true);
    expect(debuggerFix.diagnostics?.[0]?.code).toBe("Lint/Debugger");
    const debuggerDocEdit = debuggerFix.edit
      ?.documentChanges?.[0] as TextDocumentEdit;
    expect(debuggerDocEdit.textDocument).toEqual({ uri, version: 7 });

    const outputFix = quickFixes.find((a) => a.title.includes("Rails/Output"))!;
    expect(outputFix.title).toBe("PrismCop: Fix Rails/Output (unsafe)");
    expect(outputFix.isPreferred).toBe(false);
    expect(outputFix.diagnostics?.[0]?.code).toBe("Rails/Output");

    // Default SourceFixAll includes ONLY safe fixes (Lint/Debugger)
    expect(fixAll).toBeDefined();
    const fixAllDocEdit = fixAll!.edit
      ?.documentChanges?.[0] as TextDocumentEdit;
    expect(fixAllDocEdit.textDocument).toEqual({ uri, version: 7 });
    expect(fixAllDocEdit.edits).toHaveLength(1);

    // Opt-in includeUnsafeFixAll includes all 3 fixes in reverse offset order (N1)
    const unsafeActions = store.buildCodeActions(
      uri,
      { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      { includeUnsafeFixAll: true }
    );
    const unsafeFixAll = unsafeActions.find(
      (a) => a.kind === CodeActionKind.SourceFixAll
    )!;
    const unsafeDocEdit = unsafeFixAll.edit
      ?.documentChanges?.[0] as TextDocumentEdit;
    expect(unsafeDocEdit.edits).toHaveLength(3);
    expect(unsafeDocEdit.edits[0]!.range.start.line).toBeGreaterThan(
      unsafeDocEdit.edits[2]!.range.start.line
    );
  });

  it("rejects duplicate zero-length insertions and skips child AST fixes inside rewritten ancestors", () => {
    const dedupedZero = selectNonOverlappingFixes([
      { startOffset: 5, endOffset: 5, newText: " a", safe: true },
      { startOffset: 5, endOffset: 5, newText: " b", safe: true },
    ]);
    expect(dedupedZero).toHaveLength(1);
    expect(dedupedZero[0]?.newText).toBe(" a");

    const zeroInsideReplace = selectNonOverlappingFixes([
      { startOffset: 5, endOffset: 5, newText: " X", safe: true },
      { startOffset: 5, endOffset: 10, newText: "REPLACED", safe: true },
    ]);
    expect(zeroInsideReplace).toHaveLength(1);
    expect(zeroInsideReplace[0]?.newText).toBe("REPLACED");

    // Outer CallNode `[0, 18]` rewritten at `[0, 4]`; child AST node `[5, 18]` rewritten at `[10, 14]`
    const ancestorFiltered = selectNonOverlappingFixes([
      {
        startOffset: 0,
        endOffset: 4,
        newText: "Rails.logger.info",
        safe: false,
        nodeRange: { startOffset: 0, endOffset: 18 },
      },
      {
        startOffset: 10,
        endOffset: 14,
        newText: "safe_load",
        safe: false,
        nodeRange: { startOffset: 5, endOffset: 18 },
      },
    ]);
    expect(ancestorFiltered).toHaveLength(1);
    expect(ancestorFiltered[0]?.newText).toBe("Rails.logger.info");

    const mapper = new SourceMapper("puts YAML.load(x)");
    const store = new FixerStore();
    store.set("file:///x.rb", 1, mapper, [
      {
        code: "Test/Unsafe",
        message: "unsafe",
        severity: DiagnosticSeverity.Warning,
        startOffset: 0,
        length: 4,
        fix: { startOffset: 0, endOffset: 4, newText: "log", safe: false },
      },
    ]);
    // No safe fixes -> SourceFixAll omitted when includeUnsafeFixAll is false
    const safeOnlyActions = store.buildCodeActions("file:///x.rb", {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 4 },
    });
    expect(
      safeOnlyActions.find((a) => a.kind === CodeActionKind.SourceFixAll)
    ).toBeUndefined();

    expect(
      applyFixes("abcdef", [
        { startOffset: 2, endOffset: 2, newText: "1", safe: true },
        { startOffset: 2, endOffset: 2, newText: "2", safe: true },
      ])
    ).toBe("ab1cdef");
  });
});
