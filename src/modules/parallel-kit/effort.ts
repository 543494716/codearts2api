/**
 * 平行渠道统一「默认思考程度」。
 *
 * agent（客户端）未指定思考程度时，默认按 `high` 执行；一旦显式指定
 * （`reasoning_effort` 或 `reasoning.effort`，包含 `none`/`off` 等关闭值），
 * 一律原样保留，按 agent 的设置执行。
 */

export const DEFAULT_REASONING_EFFORT = "high"

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function specified(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ""
}

/**
 * 原地给请求体补默认 `reasoning_effort`（仅当 agent 未显式指定时）。
 * 返回同一个对象，便于在分流前直接改写已解析的 body。
 */
export function applyDefaultReasoningEffort(
  body: unknown,
  effort: string = DEFAULT_REASONING_EFFORT,
): void {
  if (!isRecord(body)) return
  if (specified(body["reasoning_effort"])) return
  const reasoning = body["reasoning"]
  if (isRecord(reasoning) && specified(reasoning["effort"])) return
  body["reasoning_effort"] = effort
}
