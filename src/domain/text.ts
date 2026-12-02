/** Shortens text to fit a column limit, marking that it was cut. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * PostgreSQL text columns cannot store the NUL character (\u0000): an insert containing one fails.
 * It is valid in JSON and JavaScript strings, so it must be rejected before it reaches the database.
 */
export function hasNoNul(text: string): boolean {
  return !text.includes('\u0000');
}
