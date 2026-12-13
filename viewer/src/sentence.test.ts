import { describe, expect, it } from "vitest";
import { firstSentence } from "./sentence";

describe("firstSentence", () => {
  it("drops a heading underline and keeps the heading", () => {
    expect(firstSentence("Requests HTTP Library\n~~~~~~~~~~~~~~~~~~~~~\n\nRequests is an HTTP library.")).toBe("Requests HTTP Library");
  });
  it("reads a plain first sentence", () => {
    expect(firstSentence("Sends a GET request. Returns a Response.")).toBe("Sends a GET request.");
  });
  it("joins a sentence wrapped over lines", () => {
    expect(firstSentence("Sends a request\nto the server. More.")).toBe("Sends a request to the server.");
  });
  it("drops a Markdown heading mark", () => {
    expect(firstSentence("# Tools\n\nSmall helpers.")).toBe("Tools");
  });
  it("is undefined for nothing", () => {
    expect(firstSentence(undefined)).toBeUndefined();
  });
});
