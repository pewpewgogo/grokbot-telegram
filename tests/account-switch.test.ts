import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WriteControls } from "../src/tools/writes.ts";

describe("send allowlist across accounts", () => {
  it("stops treating the previous account as me and drops its drafts", async () => {
    let me = "111";
    const writes = new WriteControls(
      { allowlist: ["me"], maxSendsPerHour: 20, requireHumanConfirm: false },
      {
        getMe: async () => ({ id: me, bot: false, premium: false }),
        getChatInfo: async (chat) => ({
          id: chat === "me" ? me : chat,
          kind: "user",
          title: "Chat",
        }),
      },
    );
    await writes.assertRecipient("111");
    await assert.rejects(() => writes.assertRecipient("222"), (err: unknown) => (err as { code?: string }).code === "FORBIDDEN");
    const draft = writes.drafts.create({
      kind: "send",
      chat: "me",
      to: { id: "111", title: "Ada", kind: "user" },
      text: "hello",
      parse_mode: "plain",
    });

    me = "222";
    writes.resetAccount();

    assert.equal(writes.drafts.peek(draft.id), undefined);
    await writes.assertRecipient("222");
    await assert.rejects(() => writes.assertRecipient("111"), (err: unknown) => (err as { code?: string }).code === "FORBIDDEN");
  });
});
