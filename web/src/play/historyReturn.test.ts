import { describe, expect, it } from "vitest";
import { historyReturn } from "./historyReturn";

describe("online game history return", () => {
  it("retains the group, search and page on leaving a game", () => {
    for (const history of ["/group?playgroup=couple&view=games&q=Éowyn&offset=50", "/table/games?playgroup=friends&filter=unfinished&offset=100"]) {
      expect(historyReturn({ history })).toBe(history);
    }
  });
  it("keeps normal online and watcher exits and rejects foreign destinations", () => {
    for (const history of [undefined, 7, "https://example.com/group?", "//example.com/group?", "/group/other?", "/profile"]) {
      expect(historyReturn({ history })).toBe("/play");
      expect(historyReturn({ history }, "/play/watch")).toBe("/play/watch");
    }
  });
});
