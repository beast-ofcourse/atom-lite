export type ToolExposure =
  "direct" | "model-only" | "hidden" | "codemode" | "deferred";

export function effectiveExposure(tool: { exposure?: string }): ToolExposure {
  switch (tool.exposure) {
    case "model-only":
    case "hidden":
    case "codemode":
    case "deferred":
      return tool.exposure;
    default:
      return "direct";
  }
}

export function isLoadableExposure(
  exposure: ToolExposure,
): exposure is "deferred" | "codemode" {
  return exposure === "deferred" || exposure === "codemode";
}

export function isScriptCallableExposure(exposure: ToolExposure): boolean {
  return exposure !== "hidden" && exposure !== "model-only";
}
