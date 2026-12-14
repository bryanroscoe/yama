// Official Commander Brackets definitions, Game Changer categories, and card-list rule floors
// from Wizards of the Coast's December 14, 2026 Commander Brackets Beta Update.
// Kept in step with `server/src/brackets.rs`.

/** Date of the Wizards Commander Brackets update reflected here. */
export const BRACKETS_AS_OF = "2026-12-14";

/** The Commander brackets, as Wizards names them (December 14, 2026). */
export const BRACKETS: { value: number; name: string }[] = [
  { value: 1, name: "Exhibition" },
  { value: 2, name: "Battlecruiser" },
  { value: 3, name: "Clash" },
  { value: 4, name: "High-Power" },
  { value: 5, name: "Unlimited" },
];

export const bracketName = (n: number): string => BRACKETS.find((b) => b.value === n)?.name ?? "";

/** Wizards' five Game Changer categories (introduced December 14, 2026). */
export type GameChangerCategory =
  | "Disruption"
  | "Tutors"
  | "Resource Advantage"
  | "Permanent Fast Mana"
  | "Combo Pieces";

/** The 59 Game Changers and their official categories as of December 14, 2026 (front-face names). */
export const GAME_CHANGER_CATEGORIES: Readonly<Record<string, GameChangerCategory>> = {
  // Disruption (17)
  "Aura Shards": "Disruption",
  "Braids, Cabal Minion": "Disruption",
  "Cyclonic Rift": "Disruption",
  "Drannith Magistrate": "Disruption",
  "Farewell": "Disruption",
  "Fierce Guardianship": "Disruption",
  "Force of Will": "Disruption",
  "Glacial Chasm": "Disruption",
  "Grand Arbiter Augustin IV": "Disruption",
  "Humility": "Disruption",
  "Narset, Parter of Veils": "Disruption",
  "Notion Thief": "Disruption",
  "Opposition Agent": "Disruption",
  "Orcish Bowmasters": "Disruption",
  "Teferi's Protection": "Disruption",
  "Tergrid, God of Fright": "Disruption",
  "The Tabernacle at Pendrell Vale": "Disruption",
  // Tutors (15)
  "Crop Rotation": "Tutors",
  "Demonic Consultation": "Tutors",
  "Demonic Tutor": "Tutors",
  "Enlightened Tutor": "Tutors",
  "Entomb": "Tutors",
  "Gamble": "Tutors",
  "Gifts Ungiven": "Tutors",
  "Imperial Seal": "Tutors",
  "Intuition": "Tutors",
  "Mystical Tutor": "Tutors",
  "Natural Order": "Tutors",
  "Survival of the Fittest": "Tutors",
  "Tainted Pact": "Tutors",
  "Vampiric Tutor": "Tutors",
  "Worldly Tutor": "Tutors",
  // Resource Advantage (11)
  "Bolas's Citadel": "Resource Advantage",
  "Field of the Dead": "Resource Advantage",
  "Griselbrand": "Resource Advantage",
  "Jeska's Will": "Resource Advantage",
  "Mana Drain": "Resource Advantage",
  "Necropotence": "Resource Advantage",
  "Rhystic Study": "Resource Advantage",
  "Seedborn Muse": "Resource Advantage",
  "Smothering Tithe": "Resource Advantage",
  "Sylvan Primordial": "Resource Advantage",
  "The One Ring": "Resource Advantage",
  // Permanent Fast Mana (12)
  "Ancient Tomb": "Permanent Fast Mana",
  "Chrome Mox": "Permanent Fast Mana",
  "Gaea's Cradle": "Permanent Fast Mana",
  "Gemstone Caverns": "Permanent Fast Mana",
  "Grim Monolith": "Permanent Fast Mana",
  "Lion's Eye Diamond": "Permanent Fast Mana",
  "Mana Vault": "Permanent Fast Mana",
  "Mishra's Workshop": "Permanent Fast Mana",
  "Mox Amber": "Permanent Fast Mana",
  "Mox Diamond": "Permanent Fast Mana",
  "Mox Opal": "Permanent Fast Mana",
  "Serra's Sanctum": "Permanent Fast Mana",
  // Combo Pieces (4)
  "Ad Nauseam": "Combo Pieces",
  "Displacer Kitten": "Combo Pieces",
  "Thassa's Oracle": "Combo Pieces",
  "Underworld Breach": "Combo Pieces",
};

const LOWER_CATEGORIES: ReadonlyMap<string, GameChangerCategory> = new Map(
  Object.entries(GAME_CHANGER_CATEGORIES).map(([k, v]) => [k.toLowerCase(), v]),
);

function normalizeFrontFace(name: string): string {
  return (name.split(" // ")[0] ?? name).trim().replace(/’/g, "'").toLowerCase();
}

/** Wizards' category for a Game Changer card name, or null if not in the December 14, 2026 table. */
export function gameChangerCategory(name: string): GameChangerCategory | null {
  return LOWER_CATEGORIES.get(normalizeFrontFace(name)) ?? null;
}

/** Whether a card name is in Wizards' Permanent Fast Mana Game Changer category. */
export function isPermanentFastMana(name: string): boolean {
  return gameChangerCategory(name) === "Permanent Fast Mana";
}

/** The Permanent Fast Mana Game Changers in `names`, preserving order. */
export function permanentFastManaIn(names: Iterable<string>): string[] {
  const out: string[] = [];
  for (const name of names) {
    if (isPermanentFastMana(name)) out.push(name);
  }
  return out;
}

/**
 * The least bracket Wizards' December 14, 2026 Game Changer guidelines allow:
 * - 0: Bracket 2 (Battlecruiser)
 * - 1–3 with 0 Permanent Fast Mana: Bracket 3 (Clash)
 * - 1–3 with 1–3 Permanent Fast Mana, or 4–6 with 0–3 Permanent Fast Mana: Bracket 4 (High-Power)
 * - 7+ total or 4+ Permanent Fast Mana: Bracket 5 (Unlimited)
 */
export function gameChangerBracketFloor(names: readonly string[]): number {
  const total = names.length;
  if (total === 0) return 2;
  const fast = permanentFastManaIn(names).length;
  if (total > 6 || fast > 3) return 5;
  if (total > 3 || fast > 0) return 4;
  return 3;
}

/**
 * Plain-language summary of Wizards' December 14, 2026 Game Changer guidelines.
 * Kept in step with `server/src/brackets.rs` (`game_changer_floor_text`).
 */
export function gameChangerFloorText(names: readonly string[]): string {
  const total = names.length;
  const fast = permanentFastManaIn(names).length;
  const gcWord = total === 1 ? "Changer" : "Changers";
  if (total === 0) {
    return "No Game Changers. That alone doesn't establish a bracket: speed, consistency and combos still matter.";
  }
  if (total > 6 && fast > 3) {
    return `${total} Game ${gcWord}, including ${fast} Permanent Fast Mana: above Bracket 4's limits of six Game Changers and three Permanent Fast Mana, so Bracket 5 (Unlimited) under the usual guidelines.`;
  }
  if (total > 6) {
    return `${total} Game ${gcWord}: above Bracket 4's limit of six, so Bracket 5 (Unlimited) under the usual guidelines.`;
  }
  if (fast > 3) {
    return `${total} Game ${gcWord}, including ${fast} Permanent Fast Mana: above Bracket 4's limit of three Permanent Fast Mana Game Changers, so Bracket 5 (Unlimited) under the usual guidelines.`;
  }
  if (total <= 3 && fast === 0) {
    return `${total} Game ${gcWord}, none from Permanent Fast Mana: within Bracket 3's limit, but the deck may belong higher.`;
  }
  if (total <= 3) {
    return `${total} Game ${gcWord}, including ${fast} Permanent Fast Mana: Bracket 3 allows no fast-mana Game Changers, so Bracket 4 or 5 under the usual guidelines.`;
  }
  const fastNote = fast > 0 ? `, including ${fast} Permanent Fast Mana` : "";
  return `${total} Game ${gcWord}${fastNote}: within Bracket 4's limit of six (up to three Permanent Fast Mana), so Bracket 4 or 5 under the usual guidelines.`;
}
