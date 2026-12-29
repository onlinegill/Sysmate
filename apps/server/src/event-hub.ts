import type { ServerEvent } from "@sysmate/contracts";
import type { WebSocket } from "ws";

const SESSION_CHECK_MS = 5_000;
/** How long an old socket gets to confirm the close before it is cut off outright. */
const REVOKE_GRACE_MS = 250;

/** Decides whether one client may see an event; `chatProfile` resolves a chat's profile. */
export type EventFilter = (
  event: ServerEvent,
  chatProfile: (chatId: string) => string | undefined,
) => boolean;

type Client = { socket: WebSocket; isValid: () => Promise<boolean>; filter?: EventFilter };

export class EventHub {
  private readonly clients = new Set<Client>();
  private readonly timer: NodeJS.Timeout;
  /** Which profile each chat belongs to, learned from the events flowing through. */
  private readonly chatProfiles = new Map<string, string>();

  constructor() {
    this.timer = setInterval(() => void this.dropExpired(), SESSION_CHECK_MS);
    this.timer.unref();
  }

  add(socket: WebSocket, isValid: () => Promise<boolean>, filter?: EventFilter): void {
    const client = { socket, isValid, filter };
    this.clients.add(client);
    socket.on("close", () => this.clients.delete(client));
    // A socket that errors without ever closing would stay in the set for the life of the
    // server, so every broadcast would keep writing to a connection nobody is reading.
    socket.on("error", () => {
      this.clients.delete(client);
      socket.terminate();
    });
  }

  publish(event: ServerEvent): void {
    if (event.type === "chat.updated") this.chatProfiles.set(event.chat.id, event.chat.profileId);
    if (event.type === "chat.removed") this.chatProfiles.delete(event.chatId);
    const data = JSON.stringify(event);
    for (const { socket, filter } of this.clients) {
      if (filter && !filter(event, (chatId) => this.chatProfiles.get(chatId))) continue;
      socket.send(data);
    }
  }

  /** Asks every client whose session has gone to close. Used by the periodic check. */
  async dropExpired(): Promise<void> {
    for (const { socket, isValid } of this.clients) {
      if (!(await isValid().catch(() => false))) socket.close(4401, "Session ended");
    }
  }

  /**
   * Signing out must end live access at once, not at the next check. Unlike `dropExpired`
   * this waits for each old socket to really finish, so a caller can promise the tab is
   * cut off before it answers.
   */
  async revoke(): Promise<void> {
    const sockets = await Promise.all(
      [...this.clients].map(async ({ socket, isValid }) =>
        (await isValid().catch(() => false)) ? undefined : socket,
      ),
    );
    await Promise.all(
      sockets.map(
        (socket) =>
          socket &&
          new Promise<void>((resolve) => {
            // A socket that is already gone never answers with a close frame.
            const timer = setTimeout(() => {
              socket.terminate();
              resolve();
            }, REVOKE_GRACE_MS);
            timer.unref();
            socket.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
            socket.close(4401, "Session ended");
          }),
      ),
    );
  }

  close(): void {
    clearInterval(this.timer);
    for (const { socket } of this.clients) socket.close(1001, "Server stopping");
  }
}
