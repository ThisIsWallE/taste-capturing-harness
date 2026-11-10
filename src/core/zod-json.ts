/** Tiny zod(v3)-shape -> JSON-schema converter, only for displaying tool schemas in the docs UI. */
import { z } from "zod";

function conv(t: z.ZodTypeAny): any {
  const d = t.description ? { description: t.description } : {};
  if (t instanceof z.ZodOptional) return conv(t.unwrap());
  if (t instanceof z.ZodString) return { type: "string", ...d };
  if (t instanceof z.ZodNumber) return { type: "number", ...d };
  if (t instanceof z.ZodBoolean) return { type: "boolean", ...d };
  if (t instanceof z.ZodEnum) return { type: "string", enum: t.options, ...d };
  if (t instanceof z.ZodArray) return { type: "array", items: conv(t.element), ...d };
  if (t instanceof z.ZodRecord) return { type: "object", additionalProperties: conv(t.valueSchema), ...d };
  if (t instanceof z.ZodObject) return { ...zodToJsonSchema(t.shape), ...d };
  return { ...d };
}

export function zodToJsonSchema(shape: z.ZodRawShape) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [k, v] of Object.entries(shape)) {
    properties[k] = conv(v as z.ZodTypeAny);
    if (!(v instanceof z.ZodOptional)) required.push(k);
  }
  return { type: "object", properties, required };
}
