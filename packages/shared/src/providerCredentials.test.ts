import { describe, expect, it } from "vitest";

import {
  createProviderCredentialStreamRedactor,
  redactProviderCredentials,
} from "./providerCredentials";

describe("provider credential stream redaction", () => {
  it.each([
    ["before sk", "-ant-api03-syntheticfixture0123456789 after"],
    ["before Bear", "er token-value after"],
    ["before ghp_1234567890", "12345678901234567890 after"],
  ])("redacts credentials split across frames", (first, second) => {
    const redactor = createProviderCredentialStreamRedactor();
    const chunks = [redactor.write(first), redactor.write(second), redactor.flush()];
    expect(chunks.join("")).toBe("before [redacted] after");
  });

  it("keeps a bounded candidate for a JWT split after a long first segment", () => {
    const text = `before eyJ${"a".repeat(90)}.eyJ${"b".repeat(300)}.ccccccccccc after`;
    for (const split of [60, 350, 422]) {
      const redactor = createProviderCredentialStreamRedactor();
      const streamed =
        redactor.write(text.slice(0, split)) + redactor.write(text.slice(split)) + redactor.flush();
      expect(streamed).toBe(redactProviderCredentials(text));
    }
  });

  it("conservatively redacts oversized incomplete JWT candidates across a frame jump", () => {
    const text = `before eyJ${"a".repeat(90)}.eyJ${"b".repeat(900)}.ccccccccccc after`;
    for (const split of [486, 660, 1022]) {
      const redactor = createProviderCredentialStreamRedactor();
      const streamed =
        redactor.write(text.slice(0, split)) + redactor.write(text.slice(split)) + redactor.flush();
      expect(streamed).toBe(redactProviderCredentials(text));
    }
  });

  it("preserves ordinary text and emits long words without buffering them", () => {
    const redactor = createProviderCredentialStreamRedactor();
    const word = "ordinary".repeat(500);
    expect(redactor.write(`hello ${word} `)).toBe(`hello ${word} `);
    expect(redactor.flush()).toBe("");
  });

  it("redacts a long token without retaining its body between frames", () => {
    const redactor = createProviderCredentialStreamRedactor();
    expect(redactor.write(`sk-${"a".repeat(1000)}`)).toBe("[redacted]");
    expect(redactor.write(`${"b".repeat(1000)} end`)).toBe(" end");
    expect(redactor.flush()).toBe("");
  });

  it("redacts tokens delivered one character at a time", () => {
    const redactor = createProviderCredentialStreamRedactor();
    const chunks = [..."before sk-ant-api03-fixture123456789 after"].map((char) =>
      redactor.write(char),
    );
    chunks.push(redactor.flush());
    expect(chunks.join("")).toBe("before [redacted] after");
  });

  it.each([
    "before sk-ant-api03-fixture123456789. after",
    "before eyJaaaaaa.eyJbbbbb.ccccc after",
    "before Bearer sk-ant-syntheticfixture after",
    "before Bearer abc+12345. after",
  ])("matches whole-string redaction for a character stream", (text) => {
    const redactor = createProviderCredentialStreamRedactor();
    const streamed = [...text].map((char) => redactor.write(char)).join("") + redactor.flush();
    expect(streamed).toBe(redactProviderCredentials(text));
  });

  it("continues consuming a Bearer value with punctuation across frames", () => {
    const redactor = createProviderCredentialStreamRedactor();
    expect(redactor.write("Bearer value$%")).toBe("[redacted]");
    expect(redactor.write("&more rest")).toBe(" rest");
  });

  it("holds a split JWT prefix until the token can be redacted", () => {
    const redactor = createProviderCredentialStreamRedactor();
    expect(redactor.write("ey")).toBe("");
    expect(redactor.write("Jabc.eyJdef.signature rest")).toBe("[redacted] rest");
  });

  it("holds a partial JWT prefix after punctuation", () => {
    const redactor = createProviderCredentialStreamRedactor();
    expect(redactor.write("before token=e")).toBe("before token=");
    expect(redactor.write("yJaaaaaa.eyJbbbbb.ccccc after") + redactor.flush()).toBe(
      "[redacted] after",
    );
  });

  it("keeps ordinary short sk text unchanged after a boundary arrives", () => {
    const redactor = createProviderCredentialStreamRedactor();
    expect(redactor.write("sk-ordinary")).toBe("");
    expect(redactor.write(" ")).toBe("sk-ordinary ");
  });

  it("retains the existing whole-string redaction behavior", () => {
    expect(redactProviderCredentials("token sk-ant-api03-fixture123456789")).toBe(
      "token [redacted]",
    );
  });
});
