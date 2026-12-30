"""Build a Yama plugin ZIP without including local files or credentials.

Usage: python3 scripts/package_yama_plugin.py [--public] /absolute/path/outside/plugin/yama.zip

Without --public it is the private plugin (plugins/yama: every tool, four skills). With it, the
one submitted to OpenAI's directory (plugins/yama-public: the short list at /mcp/chat).
docs/assistant-listings.md says how each is used.
"""

import argparse
import json
from pathlib import Path
import zipfile


PLUGIN = Path(__file__).resolve().parents[1] / "plugins" / "yama"
PUBLIC_PLUGIN = PLUGIN.with_name("yama-public")
# Deliberate allowlist: do not ship an entire repository, local .env, or scratch.
FILES = (
    "plugin.json",
    "mcp.json",
    "assets/yama-logo-512.png",
    "assets/yama-icon-120.png",
    "skills/yama-setup/SKILL.md",
    "skills/yama-setup/agents/openai.yaml",
    "skills/yama-setup/assets/yama-logo-512.png",
    "skills/yama-setup/assets/yama-icon-120.png",
    "skills/yama-deck-building/SKILL.md",
    "skills/yama-deck-building/agents/openai.yaml",
    "skills/yama-deck-building/assets/yama-logo-512.png",
    "skills/yama-deck-building/assets/yama-icon-120.png",
    "skills/yama-deck-building/references/game-changer-alternatives.md",
    "skills/yama-collection-planning/SKILL.md",
    "skills/yama-collection-planning/agents/openai.yaml",
    "skills/yama-collection-planning/assets/yama-logo-512.png",
    "skills/yama-collection-planning/assets/yama-icon-120.png",
    "skills/yama-commander-research/SKILL.md",
    "skills/yama-commander-research/agents/openai.yaml",
    "skills/yama-commander-research/assets/yama-logo-512.png",
    "skills/yama-commander-research/assets/yama-icon-120.png",
    "skills/yama-commander-research/references/research-format.md",
)
PUBLIC_FILES = (
    "plugin.json",
    "mcp.json",
    "assets/yama-logo-512.png",
    "assets/yama-icon-120.png",
    "skills/yama-commander/SKILL.md",
    "skills/yama-commander/agents/openai.yaml",
    "skills/yama-commander/assets/yama-logo-512.png",
    "skills/yama-commander/assets/yama-icon-120.png",
)


def package(source: Path, output: Path, files: tuple[str, ...] = FILES) -> None:
    source = source.absolute()
    output = output.absolute()
    if output.resolve().is_relative_to(source.resolve()):
        raise ValueError("write the archive outside the plugin source directory")
    contents = {}
    for name in files:
        path = source / name
        if any(p.is_symlink() for p in (path, *path.parents)):
            raise ValueError(f"refusing symlink in plugin source: {name}")
        contents[name] = path.read_bytes()
    for name in ("plugin.json", "mcp.json"):
        json.loads(contents[name])
    with zipfile.ZipFile(output, "x", zipfile.ZIP_DEFLATED) as archive:
        for name, data in contents.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 11, 5, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--public", action="store_true", help="the plugin for OpenAI's public directory")
    args = parser.parse_args()
    if args.public:
        package(PUBLIC_PLUGIN, args.output, PUBLIC_FILES)
    else:
        package(PLUGIN, args.output)
    print(f"Built {args.output.absolute()}")
