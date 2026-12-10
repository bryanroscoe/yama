// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Details } from "./ui";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const details = () => host.querySelector("details")!;
const press = (el: Element) => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  act(() => {
    el.dispatchEvent(event);
  });
  return event;
};

describe("Details with help", () => {
  it("keeps the summary to its label, with the help beside it", () => {
    act(() =>
      root.render(
        <Details label="Bleed" help={<p>Picture past the cut.</p>}>
          Body
        </Details>,
      ),
    );
    expect(host.querySelector("summary")!.textContent).toBe("Bleed");
    expect(host.querySelector("summary button")).toBeNull();
    const button = host.querySelector(".details-help button")!;
    expect(button.getAttribute("aria-label")).toBe("Help: Bleed");
    press(button);
    expect(host.querySelector('[role="note"]')?.textContent).toBe("Picture past the cut.");
    expect(details().open).toBe(false);
  });

  it("still folds from its label", () => {
    act(() =>
      root.render(
        <Details label="Cutting machine" open help={<a href="#discord">Discord</a>}>
          Body
        </Details>,
      ),
    );
    expect(details().open).toBe(true);
    press(host.querySelector("summary")!);
    expect(details().open).toBe(false);
  });
});
