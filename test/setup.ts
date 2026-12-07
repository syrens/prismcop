// Narrowly suppress Node's ExperimentalWarning for WASI during Vitest runs
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = function (
  warning: string | Error,
  ...args: unknown[]
): void {
  const msg = typeof warning === "string" ? warning : warning?.message ?? "";
  const firstArg = args[0];
  const type =
    typeof firstArg === "string"
      ? firstArg
      : firstArg && typeof firstArg === "object"
        ? (firstArg as { type?: string }).type
        : typeof warning === "object" && warning !== null
          ? warning.name
          : undefined;
  if (type === "ExperimentalWarning" && msg.includes("WASI")) {
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (origEmitWarning as (...a: any[]) => void)(warning, ...args);
};
