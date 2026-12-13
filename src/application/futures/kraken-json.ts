/**
 * JSON.parse that keeps every number written with a fraction or exponent as its exact source text, so decimals such as
 * funding rates never pass through binary floating point. Plain integers (timestamps) stay numbers.
 * Kept free of node and server-only imports so the Edge Function bundle can use it.
 */
export function parseKrakenJsonText(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && typeof context?.source === "string" && /[.eE]/.test(context.source) ? context.source : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown) as unknown;
}
