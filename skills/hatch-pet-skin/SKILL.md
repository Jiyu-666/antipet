---
name: hatch-pet-skin
description: Create, import, list, or switch custom skins for the Desk Pet (桌面宠物) plugin. Use when the user asks to generate a new custom desktop pet character/skin, import a local PNG/GIF or multi-state folder as a pet skin, list installed pet skins, or switch the active pet skin.
---

# Hatch & Manage Desk Pet Skins

This skill manages skins for the local `desk-pet` macOS desktop pet plugin.

## Paths & Utility

- Control script: `~/.gemini/config/plugins/desk-pet/scripts/pet-ctl.mjs`
- User skins directory: `~/Library/Application Support/DeskPet/skins/`
- Default active skin: `builtin:pixel-ghost` (像素幽灵, with `builtin:pixel-bot` also built in)
- Built-in skins:
  - `builtin:pixel-bot` (赛博小机器人)
  - `builtin:pixel-ghost` (像素幽灵)

## Workflow A: List or Switch Existing Skins

1. Run:
   ```bash
   node ~/.gemini/config/plugins/desk-pet/scripts/pet-ctl.mjs skins
   ```
2. Switch live without restarting the pet:
   ```bash
   node ~/.gemini/config/plugins/desk-pet/scripts/pet-ctl.mjs set-skin <skin-id>
   ```

## Workflow B: Import a Local PNG, GIF, or Multi-State Pack

Single image (`.png`, `.gif`, `.webp`, `.jpg`) automatically receives procedural breathing, working-bob, alert-jump, and glow halo animations.

Multi-state folder structure (all files optional except `idle.*`):
```text
<pack-name>/
├── idle.png      # Required fallback state (supports .png/.gif/.webp)
├── working.png   # Active running / background state
├── alert.png     # Waiting for user input / review (needs_input)
├── error.png     # Error / blocked state
├── done.png      # Turn finished (ready)
└── sleep.png     # Long idle nap
```

Import and activate immediately:
```bash
node ~/.gemini/config/plugins/desk-pet/scripts/pet-ctl.mjs import "<source-path>" "<skin-name>"
```

## Workflow C: Generate a Brand-New Custom Pet Skin with AI

When the user describes a new character (e.g., "画一只赛博小狐狸桌宠皮肤"):

1. Invoke the `image-generator` subagent with a clear sprite prompt:
   - Request a **single centered cute chibi / pixel-art character** facing slightly forward-right, full body visible with ~12% empty margin around the character, crisp dark outline, vivid colors, **pure uniform flat bright-magenta `#FF00FF` or pure solid white background with zero floor shadow and zero text/decorations** so background removal is spotless.
2. Convert the generated image to a clean **transparent-background 256×256 PNG** (removing the uniform background via edge flood-fill with soft anti-aliased alpha fringe removal so interior white highlights stay intact — never blind global white thresholding!).
3. Import and hot-switch into Desk Pet:
   ```bash
   node ~/.gemini/config/plugins/desk-pet/scripts/pet-ctl.mjs import "<transparent-png-path>" "<skin-name>"
   ```
4. If the user wants a **multi-state pack**, repeat step 1–2 for `idle.png`, `working.png`, `alert.png`, `done.png`, and `sleep.png` inside a folder and import the folder!
5. Confirm to the user which skin is now active and remind them they can switch back anytime from the pet's right-click menu.
