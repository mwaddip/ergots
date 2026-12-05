/**
 * Static type construction failure raised when building or reading an
 * expression's JVM `SType` fails (mirroring JVM `ClassCastException` or
 * Kiama type-rewrite failures during node construction).
 */
export class ExprTpeError extends Error {
  constructor(
    message: string,
    public readonly code: string
  ) {
    super(message)
    this.name = 'ExprTpeError'
  }
}
