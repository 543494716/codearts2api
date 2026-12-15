/**
 * 响应组装。
 *
 * 本渠道的上游就是标准 OpenAI 协议，响应体原样透传，所以这里只剩本地错误的
 * 统一形状 —— 不要在这里加「把正文翻译成 chunks」之类的逻辑。
 */
export function errorBody(message: string, code = "upstream_error"): Record<string, unknown> {
  return { error: { message, type: code, code } }
}
