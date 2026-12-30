import { describe, expect, it } from "vitest";
import { accessLabel, accessOf, allows, appKind, appName, authParams, caution, claudeCodeCommand, returnsTo, toolsLabel } from "./logic";

describe("the consent page's words", () => {
  it("passes on only the authorization parameters, first value of each", () => {
    const p = authParams(
      "?response_type=code&client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A3118%2Fcallback&code_challenge=xyz&code_challenge_method=S256" +
        "&scope=mcp+offline_access&state=s1&resource=https%3A%2F%2Fyama.saget.org%2Fmcp&evil=1&state=s2",
    );
    expect(p).toEqual({
      response_type: "code",
      client_id: "abc",
      redirect_uri: "http://localhost:3118/callback",
      code_challenge: "xyz",
      code_challenge_method: "S256",
      scope: "mcp offline_access",
      state: "s1",
      resource: "https://yama.saget.org/mcp",
    });
    expect(authParams("")).toEqual({});
  });

  it("names the app plainly, even when it gave no name", () => {
    expect(appName("Claude Code (yama)")).toBe("Claude Code (yama)");
    expect(appName(null)).toBe("An app that gave no name");
    expect(appName("   ")).toBe("An app that gave no name");
  });

  it("says when codes go to a program on this computer", () => {
    expect(returnsTo("localhost", true)).toBe("a program on this computer (localhost)");
    expect(returnsTo("claude.ai", false)).toBe("claude.ai");
    expect(returnsTo("oauth-redirect.googleusercontent.com", false)).toBe("Google, for Gemini (oauth-redirect.googleusercontent.com)");
    expect(returnsTo("oauth-redirect.googleusercontent.com.evil.com", false)).toBe("oauth-redirect.googleusercontent.com.evil.com");
    expect(caution(true)).toContain("/mcp in Claude Code");
    expect(caution(false)).toContain("Never allow a sign-in link someone sent you");
  });

  it("lists what the tools allow today, read only", () => {
    expect(allows(["mcp"])).toHaveLength(4);
    // The full list writes some things directly, and says so.
    expect(allows(["mcp"])[2]).toMatch(/straight away, without waiting for you$/);
    expect(allows(["mcp"])[3]).toMatch(/waits in Yama for you to apply or discard/);
    expect(allows(["mcp", "offline_access"])).toHaveLength(5);
    expect(allows([])).toEqual([]);
    // A narrower choice on the page, or a narrower scope, says less.
    expect(allows(["mcp"], "read")).toEqual(["Read your decks, plans, Review, collection, games, notes, lab runs, print projects and scanner records, including any diagnostic pictures", "Search cards"]);
    expect(allows(["mcp:stage"])[3]).toMatch(/this app can't apply one/);
    expect(allows(["mcp:read", "offline_access"])).toHaveLength(3);
    // The short list opens less, writes nothing directly, and says so.
    expect(toolsLabel()).toBe("Every tool Yama has");
    expect(toolsLabel("chat")).toBe("The shorter list of tools for chat apps");
    expect(allows(["mcp"], "apply", "chat")).toHaveLength(3);
    expect(allows(["mcp"], "read", "chat")).toEqual(["Read your decks, collection and games, and see which plans and notes you have", "Search cards, combos and rules"]);
    expect(allows(["mcp"], "stage", "chat")[2]).toMatch(/^Suggest changes to your decks, collection and shopping list\. .*can't apply one$/);
    expect(accessOf(["mcp:apply"])).toBe("apply");
    expect(accessOf(["offline_access"])).toBeNull();
    expect(accessLabel("read")).toBe("Read only");
  });

  it("gives Settings the command and a kind for each app", () => {
    expect(claudeCodeCommand("https://yama.saget.org/mcp")).toBe("claude mcp add --transport http yama https://yama.saget.org/mcp");
    expect(appKind({ redirect_host: "localhost", loopback: true })).toBe("On this computer");
    expect(appKind({ redirect_host: "claude.ai", loopback: false })).toBe("Claude on the web, desktop and phone");
    expect(appKind({ redirect_host: "chatgpt.com", loopback: false })).toBe("ChatGPT or Codex");
    expect(appKind({ redirect_host: "oauth-redirect.googleusercontent.com", loopback: false })).toBe("Gemini");
    expect(appKind({ redirect_host: "example.org", loopback: false })).toBe("example.org");
  });
});
