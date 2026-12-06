import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const HTTP_STATUS_SYMBOLS: Record<number, string> = {
  100: ":continue",
  101: ":switching_protocols",
  200: ":ok",
  201: ":created",
  202: ":accepted",
  204: ":no_content",
  206: ":partial_content",
  301: ":moved_permanently",
  302: ":found",
  303: ":see_other",
  304: ":not_modified",
  307: ":temporary_redirect",
  308: ":permanent_redirect",
  400: ":bad_request",
  401: ":unauthorized",
  402: ":payment_required",
  403: ":forbidden",
  404: ":not_found",
  405: ":method_not_allowed",
  406: ":not_acceptable",
  408: ":request_timeout",
  409: ":conflict",
  410: ":gone",
  415: ":unsupported_media_type",
  422: ":unprocessable_entity",
  429: ":too_many_requests",
  500: ":internal_server_error",
  501: ":not_implemented",
  502: ":bad_gateway",
  503: ":service_unavailable",
  504: ":gateway_timeout",
};

export const httpStatusRule: LintRule = {
  code: "Rails/HttpStatus",
  description:
    "Flags numeric HTTP status codes in `render` / `head` calls inside `app/controllers/` in favor of symbolic status names.",
  defaultSeverity: DiagnosticSeverity.Information,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!ctx.relativePath.startsWith("app/controllers/")) return;
    if (node.receiver !== null) return;
    if (node.name !== "render" && node.name !== "head") return;

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    // `head 422` (positional numeric status)
    if (node.name === "head" && args[0]?.constructor?.name === "IntegerNode") {
      const statusInt = Number(args[0].value);
      const symbol = HTTP_STATUS_SYMBOLS[statusInt];
      if (!symbol) return;

      ctx.report({
        code: this.code,
        message: `Prefer \`${symbol}\` over numeric HTTP status code \`${statusInt}\`.`,
        severity: this.defaultSeverity,
        startOffset: args[0].location.startOffset,
        length: args[0].location.length,
        fix: {
          startOffset: args[0].location.startOffset,
          endOffset: args[0].location.startOffset + args[0].location.length,
          newText: symbol,
          safe: false,
        },
      });
      return;
    }

    // `render ..., status: 422` or `head status: 200`
    for (const arg of args) {
      if (
        arg?.constructor?.name !== "KeywordHashNode" &&
        arg?.constructor?.name !== "HashNode"
      ) {
        continue;
      }

      for (const elem of arg.elements ?? []) {
        if (elem?.constructor?.name !== "AssocNode") continue;
        const keyName = elem.key?.unescaped?.value;
        if (keyName !== "status") continue;
        if (elem.value?.constructor?.name !== "IntegerNode") continue;

        const statusInt = Number(elem.value.value);
        const symbol = HTTP_STATUS_SYMBOLS[statusInt];
        if (!symbol) continue;

        ctx.report({
          code: this.code,
          message: `Prefer \`${symbol}\` over numeric HTTP status code \`${statusInt}\`.`,
          severity: this.defaultSeverity,
          startOffset: elem.value.location.startOffset,
          length: elem.value.location.length,
          fix: {
            startOffset: elem.value.location.startOffset,
            endOffset:
              elem.value.location.startOffset + elem.value.location.length,
            newText: symbol,
            safe: false,
          },
        });
      }
    }
  },
};
