/** Compact only UUID-backed references. Keep human document numbers intact. */
export function documentReference(value: string) {
  return value.replace(/^((?:H[CI]-)?[0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{8}([0-9a-f]{4})$/i,'$1…$2')
}
