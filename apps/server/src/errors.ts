import type { RpcErrorCode } from "@sysmate/contracts";

/** A failure whose message is safe to show the owner. Anything else is reported generically. */
export class UserError extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
  ) {
    super(message);
  }
}
