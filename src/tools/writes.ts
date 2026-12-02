import { randomUUID } from "node:crypto";
import type { WriteSettings } from "../config.js";
import { DRAFT_TTL_MS, MAX_PENDING_DRAFTS } from "../constants.js";
import type { ChatKind, MediaKind, ParseMode, TelegramGateway } from "../domain.js";
import { TelegramToolError } from "../errors.js";
import { PeerIdSet, PeerResolver } from "../peers.js";

const HOUR_MS = 60 * 60_000;

/** A chat as resolved by Telegram at the moment a draft was made. */
export interface ResolvedChat {
  id: string;
  title: string;
  kind: ChatKind;
  username?: string;
}

export interface SendDraft {
  kind: "send";
  /** The chat reference as the caller gave it. */
  chat: string;
  to: ResolvedChat;
  text: string;
  parse_mode: ParseMode;
  reply_to?: number;
}

export interface ForwardedMessagePreview {
  id: number;
  text: string;
  truncated: boolean;
  media: MediaKind;
  sender_name?: string;
  date?: string;
}

export interface ForwardDraft {
  kind: "forward";
  from_chat: string;
  to_chat: string;
  from: ResolvedChat;
  to: ResolvedChat;
  message: ForwardedMessagePreview;
  /**
   * A digest of the whole message as Telegram returned it when the draft was made.
   * The message is read again before the forward goes out, and it is not forwarded
   * if the digest is different.
   */
  revision: string;
}

export type Draft = SendDraft | ForwardDraft;

/**
 * Drafts waiting for the person's yes. A real send names a draft, so a message can
 * only go out after an earlier call produced exactly that draft. Drafts expire, and
 * each can be claimed once.
 */
export class DraftStore {
  private readonly drafts = new Map<string, { draft: Draft; expiresAt: number }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = DRAFT_TTL_MS,
    private readonly capacity: number = MAX_PENDING_DRAFTS,
  ) {}

  create(draft: Draft): { id: string; expiresInSeconds: number } {
    for (const [id, entry] of this.drafts) {
      if (entry.expiresAt <= this.now()) this.drafts.delete(id);
    }
    while (this.drafts.size >= this.capacity) {
      const oldest = this.drafts.keys().next();
      if (oldest.done) break;
      this.drafts.delete(oldest.value);
    }
    const id = randomUUID();
    this.drafts.set(id, { draft, expiresAt: this.now() + this.ttlMs });
    return { id, expiresInSeconds: Math.floor(this.ttlMs / 1000) };
  }

  /** Looks at a draft without using it up. */
  peek(id: string): Draft | undefined {
    const entry = this.drafts.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.drafts.delete(id);
      return undefined;
    }
    return entry.draft;
  }

  /** Takes the draft out of the store. The second claim of the same id gets nothing. */
  claim(id: string): Draft | undefined {
    const draft = this.peek(id);
    this.drafts.delete(id);
    return draft;
  }

  discard(id: string): void {
    this.drafts.delete(id);
  }

  /** Drops every draft. A draft names a chat on the account that created it. */
  clear(): void {
    this.drafts.clear();
  }
}

/** A cap on sends and forwards in any one hour, whatever asked for them. */
export class SendBudget {
  private readonly spent: number[] = [];

  constructor(
    readonly maxPerHour: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds until another send is allowed. Zero when one is allowed now. */
  waitSeconds(): number {
    const cutoff = this.now() - HOUR_MS;
    while (this.spent.length > 0 && (this.spent[0] ?? 0) <= cutoff) this.spent.shift();
    if (this.spent.length < this.maxPerHour) return 0;
    const oldest = this.spent[0] ?? this.now();
    return Math.max(1, Math.ceil((oldest + HOUR_MS - this.now()) / 1000));
  }

  spend(): void {
    this.spent.push(this.now());
  }
}

export type WriteAuditEntry = Record<string, string | number | boolean>;

/**
 * Everything that limits a write besides the model: which chats may receive a
 * message, how many may be sent per hour, the drafts awaiting confirmation, and
 * whether a confirmation prompt is mandatory. One instance lives for the whole
 * process, because the MCP server object itself is rebuilt for every HTTP request.
 */
export class WriteControls {
  readonly drafts: DraftStore;
  readonly budget: SendBudget;
  readonly requireHumanConfirm: boolean;
  private readonly allowed: PeerIdSet | undefined;
  private readonly peers: PeerResolver | undefined;
  private readonly record: (entry: WriteAuditEntry) => void;

  constructor(
    settings: WriteSettings,
    gateway: Pick<TelegramGateway, "getMe" | "getChatInfo">,
    options: { audit?: (entry: WriteAuditEntry) => void; now?: () => number } = {},
  ) {
    const now = options.now ?? Date.now;
    this.drafts = new DraftStore(now);
    this.budget = new SendBudget(settings.maxSendsPerHour, now);
    this.requireHumanConfirm = settings.requireHumanConfirm;
    if (settings.allowlist === "any") {
      this.peers = undefined;
      this.allowed = undefined;
    } else {
      const peers = new PeerResolver(gateway, now);
      this.peers = peers;
      this.allowed = new PeerIdSet(settings.allowlist, peers);
    }
    this.record = options.audit ?? (() => undefined);
  }

  /**
   * Forgets which chats belong to the account that was signed in before.
   * `me` is a different chat after logout and a new sign-in, and a draft from
   * the previous account must not be sendable on the next one.
   */
  resetAccount(): void {
    this.peers?.reset();
    this.allowed?.reset();
    this.drafts.clear();
  }

  /** Throws unless the chat with this resolved id may receive a message. */
  async assertRecipient(id: string): Promise<void> {
    if (!this.allowed) return;
    let ids: ReadonlySet<string>;
    try {
      ids = await this.allowed.get();
    } catch (err) {
      if (err instanceof TelegramToolError && err.code !== "NOT_FOUND") throw err;
      throw new TelegramToolError(
        "CONFIG",
        "An entry in TELEGRAM_SEND_ALLOWLIST does not match any Telegram chat, so nothing can be sent. Correct the entry and restart.",
        { cause: err },
      );
    }
    if (!ids.has(id)) {
      throw new TelegramToolError(
        "FORBIDDEN",
        "That chat is not on this server's send allowlist (TELEGRAM_SEND_ALLOWLIST). Nothing was sent. Do not try another chat.",
      );
    }
  }

  /** Records a completed write. The entry never carries message text. */
  audit(entry: WriteAuditEntry): void {
    this.record(entry);
  }
}
