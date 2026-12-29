import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionUser } from "@sysmate/contracts";

/**
 * Who is making the current request, and which profile their session is looking at.
 * The HTTP layer establishes this around each RPC call; everything below it (the chat
 * engine's active profile, the RPC handlers) reads it from here, so a signed-in member
 * only ever sees the profiles their account allows — while headless work (automations,
 * Telegram, tidy-ups) runs outside any request and keeps using the owner's active
 * profile, exactly as before accounts existed.
 */
export type CallerContext = {
  user: SessionUser;
  /** The profile this session is working in. Always one the user may access. */
  profileId: string;
  /** Profile ids this user may access at all (the owner's list is every profile). */
  allowedProfiles: string[];
  /** Persists a profile switch onto the caller's session. */
  selectProfile: (profileId: string) => Promise<void>;
};

export const callerContext = new AsyncLocalStorage<CallerContext>();

export const currentCaller = (): CallerContext | undefined => callerContext.getStore();
