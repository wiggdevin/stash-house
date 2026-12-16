/** Audit wave 3 (astra-agent-ui-sub-r1-4): the design-loop brief counts code points, as the server schema does. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LoopRequestSchema } from "@stash/schema";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "@/agent-ui/dock/Composer";

afterEach(cleanup);

function LoopComposer({ onSend }: { onSend: () => void }) {
  const [value, setValue] = useState("");
  return (
    <Composer value={value} setValue={setValue} busy={false} loop placeholder="Brief" inputRef={createRef<HTMLTextAreaElement>()}
      onSend={onSend} onStop={() => {}} onEmptyBackspace={() => {}} onRecall={() => {}} reduced />
  );
}

describe("design loop brief limit", () => {
  it("runs a 4,000-code-point brief with an emoji (4,001 UTF-16 units)", () => {
    const brief = "a".repeat(3999) + "🎨";
    expect(brief.length).toBe(4001);
    expect(LoopRequestSchema.shape.brief.safeParse(brief).success).toBe(true);
    const onSend = vi.fn();
    render(<LoopComposer onSend={onSend} />);
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: brief } });
    expect((screen.getByTestId("agent-send") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("still blocks a brief of 4,001 code points", () => {
    render(<LoopComposer onSend={() => {}} />);
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "a".repeat(4000) + "🎨" } });
    expect((screen.getByTestId("agent-send") as HTMLButtonElement).disabled).toBe(true);
  });
});
