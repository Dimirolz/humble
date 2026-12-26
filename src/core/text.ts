// Two small things about text from outside.

/** a table looked up by text from outside. Not a plain object: that one also answers to "constructor" and "toString" */
export const table = <T>(o: Record<string, T>): ReadonlyMap<string, T> => new Map(Object.entries(o));

/** at most n UTF-16 units, never half a character */
export const cut = (s: string, n: number): string => (s.length > n && (s.charCodeAt(n - 1) & 0xfc00) === 0xd800 ? s.slice(0, n - 1) : s.slice(0, n));
