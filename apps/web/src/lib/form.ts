/** Reads a text field from a form; file inputs and missing fields become "". */
export function field(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
}
