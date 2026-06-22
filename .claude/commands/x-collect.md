# /x-collect

Slash entry for the **x-collect** skill. Authoritative instructions live in `SKILL.md` at the project root — read it first, then follow the routing below.

## Routing $ARGUMENTS

| Pattern | Mode |
|---|---|
| an X/Twitter post URL | collect that single post (text + media + translation) into the library |
| `monitor` or empty | run the watchlist monitor — batch-collect new posts from `watchlist.json` |

Source (`collect.ts` / `monitor.ts`) sits at the project root. Install by cloning into `~/.codex/skills/x-collect` or `~/.claude/skills/x-collect`. Needs Chrome login state + a proxy (X / 图床).
