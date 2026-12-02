import { parseChatRef } from "./chat-ref.js";
import type { TelegramGateway } from "./domain.js";

const USERNAME_TTL_MS = 10 * 60_000;
const USERNAME_CACHE_LIMIT = 500;

/**
 * Turns a chat reference into the canonical chat id the rest of the server uses
 * (`123` for a user, `-123` for a group, `-100123` for a channel), so that policy
 * checks compare like with like. A numeric reference needs no lookup. `me` and
 * usernames are looked up through the gateway and remembered.
 */
export class PeerResolver {
  private self: Promise<string> | undefined;
  private readonly usernames = new Map<string, { id: Promise<string>; expiresAt: number }>();

  constructor(
    private readonly gateway: Pick<TelegramGateway, "getMe" | "getChatInfo">,
    private readonly now: () => number = Date.now,
  ) {}

  idOf(reference: string): Promise<string> {
    const ref = parseChatRef(reference);
    switch (ref.kind) {
      case "id":
        return Promise.resolve(ref.id);
      case "self":
        return this.selfId();
      case "username":
        return this.usernameId(ref.username);
      default: {
        const unreachable: never = ref;
        return unreachable;
      }
    }
  }

  /** Drops ids learned for the previous account. `me` is a different chat after a new sign-in. */
  reset(): void {
    this.self = undefined;
    this.usernames.clear();
  }

  private selfId(): Promise<string> {
    this.self ??= this.gateway
      .getMe()
      .then((me) => me.id)
      .catch((err: unknown) => {
        this.self = undefined;
        throw err;
      });
    return this.self;
  }

  private usernameId(username: string): Promise<string> {
    const cached = this.usernames.get(username);
    if (cached && cached.expiresAt > this.now()) return cached.id;
    if (this.usernames.size >= USERNAME_CACHE_LIMIT) this.usernames.clear();
    const id = this.gateway
      .getChatInfo(`@${username}`)
      .then((info) => info.id)
      .catch((err: unknown) => {
        this.usernames.delete(username);
        throw err;
      });
    this.usernames.set(username, { id, expiresAt: this.now() + USERNAME_TTL_MS });
    return id;
  }
}

/**
 * Resolves a configured list of chat references to a set of ids, once. A list entry
 * that cannot be resolved makes the whole set unavailable, so a policy built on it
 * fails closed instead of quietly skipping the entry. The lookup is retried on the
 * next call.
 */
export class PeerIdSet {
  private ids: Promise<ReadonlySet<string>> | undefined;

  constructor(
    private readonly references: readonly string[],
    private readonly resolver: PeerResolver,
  ) {}

  /** Forces the next check to resolve the list again for the account that is signed in now. */
  reset(): void {
    this.ids = undefined;
  }

  get(): Promise<ReadonlySet<string>> {
    this.ids ??= Promise.all(this.references.map((reference) => this.resolver.idOf(reference)))
      .then((ids) => new Set(ids))
      .catch((err: unknown) => {
        this.ids = undefined;
        throw err;
      });
    return this.ids;
  }
}
