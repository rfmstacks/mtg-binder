# Binder Catalog

A simple web app for cataloguing a Magic: The Gathering collection stored in zip binders (Vault X style). Photograph a binder page, line up the pocket grid, and the app reads each card and remembers exactly which binder, page, and slot it sits in.

Works on phones and computers. Everything is saved in this browser (IndexedDB). Use Backup to export a JSON or CSV copy.

## How to use

1. Open `index.html` through a web host (GitHub Pages is perfect) or a local web server. Opening the file directly can block parts of the app.
2. Create a binder. Give it a name, pick 360 or 480 cards (or a custom size), and choose 9 pockets (3×3) or 12 pockets (4 rows × 3 columns).
3. Open the binder and tap **Scan a page**. You can number the page and optionally name it, for example “Secret Lair: Goblinstorm” or “Rebecca Guay art”.
4. Take a photo of the page (phone) or upload one (computer). Drag the gold corners so the grid matches the pockets, then continue.
5. Check each card the app found. If the name is wrong or missing, type it and pick a suggestion (or press Enter to search). Then pick the right printing, mark the card foil or non-foil, or mark the pocket empty. Save when you are happy.
6. You can fix a saved card later: open it from a binder page and change the name, set, or foil finish there too.
7. Browse binders and pages, or use Search to ask “where is my Sol Ring?” Foil cards show a small Foil badge.

## Taking photos

The reader works best when it can see each card’s name bar and the type line just under the art.

- Hold the phone straight over the page, not from a sharp angle.
- Fill the frame with the binder page, leaving only a little background.
- Make sure the whole page is in focus and reasonably bright.
- Tilt slightly if rainbow foil glare washes out a name.
- Sleeves are fine. If a name is still cut off after Auto-align, drag the gold corners so every title sits inside its cell.
- Always check the review screen. The app may name the card correctly but pick a different printing (set) than the one in the binder. Use the name box and the edition picker to fix it, and mark foil when needed.

## Review and foil

On the review screen, and later when you open a saved card, each pocket has a name field with suggestions from Scryfall as you type. Picking a suggestion (or pressing Enter) replaces the card, loads its printings so you can choose the right set, and updates the picture.

Each card also has a Non-foil / Foil switch. New cards default to non-foil, unless that printing only exists in foil. The finish is saved with the card, shows as a small Foil badge in binder, page, and collection views, and is included in JSON and CSV backups.

## Publishing on GitHub Pages

This is a static site: no build step. Push the files in this folder to a GitHub repository, then in the repo’s Settings → Pages, set the source to the branch that holds these files (usually `main`, folder `/`). The site will be at `https://YOUR_USER.github.io/REPO_NAME/`.

## Privacy

Card photos are processed in your browser. Lookups go to the free [Scryfall](https://scryfall.com) card database. Your collection never leaves this device unless you export a backup.
