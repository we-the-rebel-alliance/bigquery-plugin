/** One own property from a configuration record, never an inherited Object.prototype member. */
export function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  if (record === undefined || !Object.hasOwn(record, key)) return undefined
  return record[key]
}
