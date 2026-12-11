import { describe, expect, it } from "vitest";
import { readFlow } from "./flow";

const SRC = `def send(self, request: PreparedRequest, *, timeout=None, **kwargs) -> Response:
    """Send a request.

    More words.
    """
    kwargs.setdefault("stream", self.stream)
    kwargs.setdefault("verify", self.verify)
    if isinstance(request, Request):
        raise ValueError("no")
    start = clock()
    adapter = self.get_adapter(url=request.url)
    r = adapter.send(request, **kwargs)  # send(it)
    for resp in history:
        dispatch_hook("response", resp)
    return r`.split("\n");

describe("readFlow", () => {
  const f = readFlow(SRC, 100);
  it("reads the inputs without self, stars or annotations", () => {
    expect(f.inputs).toEqual(["request", "timeout", "**kwargs"]);
  });
  it("skips the docstring and keeps steps in order with their lines", () => {
    expect(f.steps[0]).toMatchObject({ kind: "do", from: 105, calls: ["kwargs.setdefault"] });
    const b = f.steps.find((s) => s.kind === "branch")!;
    expect(b).toMatchObject({ from: 107, to: 108, exits: true });
    expect(f.steps.find((s) => s.kind === "loop")!.calls).toEqual(["dispatch_hook"]);
    expect(f.steps[f.steps.length - 1].kind).toBe("return");
  });
  it("lists calls once, never from strings or comments, and the outputs", () => {
    expect(f.callees).toContain("get_adapter");
    expect(f.callees).toContain("adapter.send");
    expect(f.callees).not.toContain("send");
    expect(f.outputs).toEqual([
      { line: 108, text: 'ValueError("")', raise: true },
      { line: 114, text: "r", raise: false },
    ]);
  });
});
