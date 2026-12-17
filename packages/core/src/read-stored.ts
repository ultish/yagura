import { z } from "zod";

// Rows outlive the schema that wrote them. A field added since is filled with its default and nothing else is checked, so a
// row that today's write-time rules would refuse is still read.
export function readStored<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const s: z.ZodTypeAny = schema;
  if (s instanceof z.ZodEffects) return readStored(s.innerType(), value);
  if (s instanceof z.ZodDefault) return readStored(s.removeDefault(), value === undefined ? s._def.defaultValue() : value);
  if (s instanceof z.ZodOptional || s instanceof z.ZodNullable) return value == null ? value : readStored(s.unwrap(), value);
  if (s instanceof z.ZodArray) return Array.isArray(value) ? value.map((v) => readStored(s.element, v)) : value;
  if (s instanceof z.ZodObject && value && typeof value === "object") {
    const out = { ...(value as Record<string, unknown>) };
    for (const [key, field] of Object.entries(s.shape as z.ZodRawShape)) {
      const read = readStored(field, out[key]);
      if (read !== undefined) out[key] = read;
    }
    return out;
  }
  return value;
}
