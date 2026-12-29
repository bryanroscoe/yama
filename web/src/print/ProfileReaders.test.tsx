// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../api", async (orig) => ({ ...(await orig<typeof import("../api")>()), api: mock.api }));
import { ProfileCutCheck } from "./ProfileReaders";

const zero = { cutShiftX: 0, cutShiftY: 0 };
const cut = { id: "sheet001", date: "2026-12-28", mat: "electrostatic", cutWith: zero, says: { cutShiftX: 0, cutShiftY: -0.6 }, turn: 0, stretchX: 0, stretchY: 0, spread: 0.1, readings: [] };
const settings = { ...DEFAULT_SETTINGS, registration: "scm" as const, cutMat: "electrostatic" as const };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let skipped: boolean;

// Two profiles with one cutter: the server keeps one log for both.
const profile = (id: string) => ({ id, name: id, printer: "Photo printer", paper: id, notes: "", default: false, settings, cut_log: [skipped ? { ...cut, skip: true } : cut], created_at: "", updated_at: "" });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  skipped = false;
  mock.api.mockReset();
  mock.api.mockImplementation(async (path: string, init?: { method?: string; json?: { skip: boolean } }) => {
    if (init?.method === "PUT") {
      skipped = init.json!.skip;
      return profile(path.split("/")[4]!);
    }
    if (path === "/api/print/profiles") return { profiles: [profile("matte"), profile("glossy")], max: 50 };
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

const show = async (id: string) => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ProfileCutCheck key={id} settings={{ ...settings, profileId: id }} slots={[0]} onApply={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const used = () => host.querySelector<HTMLInputElement>("input[aria-label='Use cut sheet 1 in the average']")!;

it("a sheet left out on one profile is left out on the other with the same cutter", async () => {
  await show("matte");
  expect(used().checked).toBe(true);
  await act(async () => used().click());
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  expect(used().checked).toBe(false);
  await show("glossy");
  expect(used().checked).toBe(false);
});
