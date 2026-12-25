import { describe, expect, it } from "vitest";

import { buildDraftMime, referencesChain, replySubject, sanitizeHeaderValue, toGmailRaw } from "@/domain/email/draft-mime";

const bodyOf = (mime: string) => Buffer.from(mime.split("\r\n\r\n")[1]!.replace(/\r\n/g, ""), "base64").toString("utf8");

describe("draft MIME", () => {
  it("builds a plain-text reply with threading headers", () => {
    const mime = buildDraftMime({
      to: ["a@buyer.io", "b@buyer.io"],
      subject: "Re: Pricing",
      bodyText: "Hi,\nThursday works.\n",
      inReplyTo: "<m2@mail.test>",
      references: ["<m1@mail.test>"],
    });
    expect(mime).toContain("To: a@buyer.io, b@buyer.io\r\n");
    expect(mime).toContain("Subject: Re: Pricing\r\n");
    expect(mime).toContain("In-Reply-To: <m2@mail.test>\r\n");
    expect(mime).toContain("References: <m1@mail.test> <m2@mail.test>\r\n");
    expect(mime).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(bodyOf(mime)).toBe("Hi,\r\nThursday works.\r\n");
  });

  it("cannot be made to add headers", () => {
    const mime = buildDraftMime({ to: ["a@b.io\r\nBcc: evil@x.io"], subject: "Hi\r\nBcc: evil@x.io", bodyText: "x" });
    const headerBlock = mime.split("\r\n\r\n")[0]!;
    expect(headerBlock).not.toMatch(/^Bcc:/m);
    expect(sanitizeHeaderValue("a\nb\u0000c")).toBe("a b c");
  });

  it("encodes non-ASCII subjects and drops malformed message ids", () => {
    const mime = buildDraftMime({ to: ["a@b.io"], subject: "नमस्ते — pricing", bodyText: "x", inReplyTo: "not an id" });
    expect(mime).toMatch(/Subject: =\?UTF-8\?B\?/);
    expect(mime).not.toContain("In-Reply-To");
    expect(referencesChain(["<a@x>", "bad", "<a@x>"], "<b@x>")).toEqual(["<a@x>", "<b@x>"]);
  });

  it("writes reply subjects once and makes Gmail's raw form", () => {
    expect(replySubject("Pricing", "Deal")).toBe("Re: Pricing");
    expect(replySubject("RE: Pricing", "Deal")).toBe("RE: Pricing");
    expect(replySubject(null, "Acme")).toBe("Re: Acme");
    expect(toGmailRaw("To: a@b.io")).not.toMatch(/[+/=]/);
  });
});
