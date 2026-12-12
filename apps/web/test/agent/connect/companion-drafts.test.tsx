import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openChat(send: () => Promise<Response>) {
  const connections = ["first", "second"].map(id => ({
    id, name: id, kind: "companion", scope: { type: "canvas", canvasId: id },
    expires: Date.now() + 3600_000, lastSeen: null, history: [], job: null,
  }));
  vi.stubGlobal("fetch", vi.fn(async (_url, init) =>
    init?.method === "POST" ? send() : Response.json({ connections }),
  ));
  render(<AgentConnections initialCanvas="first" />);
  const chats = await screen.findAllByRole("button", { name: "Chat" });
  fireEvent.click(chats[0]!);
  return chats;
}

function pendingSend() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

const message = () => screen.getByLabelText("Message") as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(message(), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Send to my agent" }));

it("keeps the draft when the companion refuses a send", async () => {
  await openChat(async () => Response.json({ error: "A request is already active" }, { status: 409 }));
  type("Keep this draft");
  submit();
  expect((await screen.findByRole("alert")).textContent).toBe("A request is already active");
  expect(message().value).toBe("Keep this draft");
});

it("clears the submitted draft only after acceptance", async () => {
  const pending = pendingSend();
  await openChat(() => pending.promise);
  type("Submit this");
  submit();
  expect(message().value).toBe("Submit this");
  pending.resolve(Response.json({}));
  await waitFor(() => expect(message().value).toBe(""));
});

it("keeps a separate draft for each companion connection", async () => {
  const chats = await openChat(async () => Response.json({}));
  type("First only");
  fireEvent.click(chats[1]!);
  expect(message().value).toBe("");
  type("Second only");
  fireEvent.click(chats[0]!);
  expect(message().value).toBe("First only");
  fireEvent.click(chats[1]!);
  expect(message().value).toBe("Second only");
});

it("clears only the sending connection's unchanged draft", async () => {
  const pending = pendingSend();
  const chats = await openChat(() => pending.promise);
  type("First only");
  submit();
  type("New first draft");
  fireEvent.click(chats[1]!);
  type("Second only");
  pending.resolve(Response.json({}));
  await waitFor(() => expect(screen.getByRole("button", { name: "Send to my agent" }).hasAttribute("disabled")).toBe(false));
  expect(message().value).toBe("Second only");
  fireEvent.click(chats[0]!);
  expect(message().value).toBe("New first draft");
});
