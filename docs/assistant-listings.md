# Yama in ChatGPT, Claude and Gemini

Bryan, 30 Dec 2026: "I want to have the add-on type thing for ChatGPT, Claude, and Gemini for
Yama so people can use it from their web-based thingies."

All three use the same thing: Yama's MCP server, with a Yama sign-in. The address for chat apps is
`https://yama.ing/mcp/chat` ([mcp-design.md](mcp-design.md), "The short list for chat apps").
This page says what each app's directory asks for, what is ready, and what only Bryan can do.
The rules below were read on 30 Dec 2026; check the linked page again before submitting.

## Where it stands

| App | Without a listing | Directory | Status |
|---|---|---|---|
| ChatGPT | Business, Enterprise and Edu only, on the web | [Plugins](https://developers.openai.com/plugins/deploy/submission), reviewed by OpenAI | Package ready; not submitted |
| Claude | Any plan (Free: one custom connector) | [Connectors](https://claude.com/docs/connectors/building/submission); an automatic scan, then listed as Community | Ready; not submitted |
| Gemini | US, 18 or over, personal account, English, History on | [Connected Apps](https://developers.google.com/connected-apps/gpc/prerequisites), reviewed by Google; no category for games yet | Works as a custom app; listing waits on a category |

ChatGPT needs its listing the most: people on Free, Plus and Pro have no other way in.

People's own steps are in the [public guide](https://yama.ing/docs/mcp/#connect).

## What only Bryan can do

1. **A reviewer account.** Each directory wants an account its reviewers can sign in to with no
   second step, holding sample data. Yama signs in with Google only, and Google often challenges a
   new sign-in from an unfamiliar place, so a plain test Gmail account may fail review. Options:
   a test Gmail account with two-step verification off, or a sign-in for one demo account only,
   switched on during review. The second changes the "Google only" rule (AGENTS.md), so it needs
   his yes.
2. **Verify his identity** with OpenAI ([organization settings](https://platform.openai.com/settings/organization/general)).
   The listing shows that name.
3. **Accept each directory's terms and submit**, from his own accounts.

A demo account needs: Riders of Rohan (the stock list) as a deck of that name, a box of about 100
loose cards that includes a few upgrades for it, and two finished games. The test prompts in
`plugins/yama-public/plugin.json` assume it.

## ChatGPT

The package is `plugins/yama-public/`: listing text, icons, one skill, five test prompts that
should use Yama and three that shouldn't. Build it with
`python3 scripts/package_yama_plugin.py --public /absolute/path/yama-commander-1.0.0.zip`.

1. Open [Plugins](https://platform.openai.com/plugins), **Upload new or existing plugin**, choose
   the verified identity and upload the ZIP.
2. In **MCPs**, press **Connect** and sign in with the demo account. For the domain check, set the
   token it shows as `YAMA_OPENAI_APPS_CHALLENGE` in saget's `yama.env` and recreate the container;
   it is then served at `/.well-known/openai-apps-challenge`. Wait for the tool scan.
   Then give a reason for each tool's three hints, which [the validator](https://developers.openai.com/plugins/deploy/submission-errors)
   asks for. By kind of tool:
   - Reads: only reads what Yama holds, changes nothing. `search_combos` and `search_rules` also
     read a public outside source, so they are open world.
   - `save_deck`, `edit_deck`, `add_to_collection`, `add_wish`: store a waiting change for the person
     to review; nothing is replaced or removed.
   - `apply_change`: applies a change the person agreed to, which can replace a deck's list, so it is
     destructive. `discard_change`: throws a waiting change away, so it is destructive too.
3. In **Review details**, enter the demo account's sign-in and the link to a short screen
   recording that shows the main uses on desktop and phone. Both are needed and neither goes in the ZIP.
4. **Submit for review.** Once approved, press **Publish plugin**: approval alone doesn't list it.

The private plugin ([codex-plugin.md](codex-plugin.md)) stays as it is, with every tool.

## Claude

Open [the developer portal](https://claude.ai/directory/manage), **Submit new**, **MCP connector**.
Any paid plan may submit. The fields:

| Field | Value |
|---|---|
| Server URL | `https://yama.ing/mcp/chat` |
| Name | Yama |
| One line (200) | Commander deck help that knows your decks and the cards you own. |
| Description | `longDescription` in `plugins/yama-public/plugin.json` |
| Documentation | `https://yama.ing/docs/mcp/` |
| Privacy policy | `https://yama.ing/privacy/` |
| Support | `https://yama.ing/about/#contact` |
| Icon | `design/logo/yama-logo-512.png` |
| Example prompts | The three in `defaultPrompt` |
| Sign-in | OAuth, dynamic client registration |

Don't put the demo account's sign-in in the portal: a reviewer asks for it by email if they test it.

## Gemini

The custom app needs nothing from us beyond what is built. For the directory: the
[Connected Console](https://connected.google.com/console), connection type **MCP server**, a
512 by 512 icon, a description under 30 words, three capabilities, three example prompts, and the
token it gives in `YAMA_GOOGLE_CONNECTED_APPS` (served at `/.well-known/google-connected-apps`).
On 30 Dec 2026 its categories were music, content creation, grocery, real estate, local services,
events, productivity, CRM and small business finance. A category can't be changed later, so wait
for one that fits rather than file Yama under the wrong one.

## Rules that shape what the short list may do

- **A directory holds an app to the tools it scanned.** Adding, removing or renaming a tool in
  `server/src/mcp/chat.rs`, or changing one's description, means a new version and another scan.
- **Few tools.** Google flags servers with dozens of them. `tests_catalog.rs` keeps the list under 24.
- **Every tool says all three hints**: `readOnlyHint`, `destructiveHint` and `openWorldHint`.
- **Only data Yama may serve.** OpenAI refuses unofficial connectors to other services, and
  Anthropic asks that an app own or have leave for the API behind it. So EDHREC recommendations
  and reading Moxfield or Archidekt lists stay on `/mcp`.
- **No ads, sales or payments**, and nothing that reads as made or endorsed by OpenAI, Anthropic,
  Google or Wizards of the Coast.
- **Google's refresh tokens stay the same** when used. Every other app's rotate.
