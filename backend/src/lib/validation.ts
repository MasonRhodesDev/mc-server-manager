import type { ValidationError } from "elysia";

export function describeInvalidRequest({ type, valueError }: ValidationError): string {
  const field = valueError?.path.slice(1).replaceAll("/", ".") || type;
  return `Invalid ${field}: ${valueError?.schema.type ? `expected ${valueError.schema.type}` : "wrong value"}`;
}
