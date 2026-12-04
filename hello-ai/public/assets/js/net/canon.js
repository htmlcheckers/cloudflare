/** Deterministic JSON (sorted keys) used for signatures. The "sig" field is never signed. */
export function canon(value, skip = "sig") {
  if (Array.isArray(value)) return `[${value.map((v) => canon(v, skip)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => k !== skip && value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(value[k], skip)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
