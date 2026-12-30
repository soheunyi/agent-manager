// Shared HTTP-status error thrown by Registry and its sub-stores.
// Kept in a leaf module so sub-stores do not form runtime import cycles with registry.ts.

export class RegistryError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
