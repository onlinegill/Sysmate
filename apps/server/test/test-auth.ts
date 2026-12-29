import { CSRF_HEADER } from "@sysmate/contracts";

type InjectApp = {
  inject: (options: Record<string, unknown>) => Promise<{
    statusCode: number;
    json: <T>() => T;
  }>;
};

/**
 * Sign-in and a password change carry the workspace password, so the server requires the
 * token it hands out at GET /v1/auth/bootstrap. Tests fetch it the same way the web app does.
 */
export const pendingCsrf = async (app: InjectApp, headers: Record<string, string>): Promise<string> =>
  (await app.inject({ method: "GET", url: "/v1/auth/bootstrap", headers })).json<{ csrfToken: string }>().csrfToken;

/** Headers for a sign-in or password attempt: origin, host and the bootstrap token. */
export const authHeaders = async (app: InjectApp, headers: Record<string, string>) => ({
  ...headers,
  [CSRF_HEADER]: await pendingCsrf(app, headers),
});
