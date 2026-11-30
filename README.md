# Virtual Binder

A virtual zip binder for a Magic: The Gathering collection. Flip the pages, see the cards in the same pockets as the real binder, then go open it at the right spot.

Works on phones, tablets, and computers. Everything is saved in this browser (IndexedDB). Use Backup to export a JSON or CSV copy.

This is a static site: no build step. Open `index.html` through a web host (GitHub Pages is perfect) or a local web server. Opening the file directly can block parts of the app.

## How to use

1. Create a binder. Give it a name, pick 360 or 480 cards (or a custom size), and choose 9 pockets (3×3) or 12 pockets (4 columns × 3 rows, like a Vault X 480 — wider pages). You can also pick a cover color, a finish (leather, matte, or carbon), and a page style (Light, Dark gray, or Black). A live preview shows the look before you create it.
2. Import your collection from ManaBox (CSV or text), or paste a list. You can drop cards into a binder (pages fill in order) or into the Inbox, then drag them into pockets.
3. Open the binder. On a phone you see one page at a time. On a wider screen, or a tablet on its side, you see a two-page spread. Every page of the binder is there, including empty ones (a 360-card binder with 9 pockets has 40 pages). Flip with the large arrows on either side, by clicking the right page (forward) or the left page (back), by dragging a page corner, by swiping, or with the keyboard arrows. On the cover, clicking the leather also opens the book.
4. Long-press a card on a phone (or drag it on a computer) to move it. Drop it on a pocket to move or swap. Drag to the edge of the page to turn while you hold the card. There is also a Tap mode: tap a card, then tap a pocket. Undo is on the toolbar (and Ctrl+Z / ⌘Z).
5. Tap a card to edit it: name (with suggestions), printing, foil, condition, language, purchase price, flags (misprint, altered, signed, proxy), notes, or move it to another binder, page, or pocket.
6. Search for a card by name. The result shows the binder, the page, and the pocket. **Go to** opens the virtual binder on that page and highlights the card.
7. The **Inbox** (and the inbox tray on an open binder) has a live search box: type a name, set code, or set name (accents and capitals do not matter). You can also filter by color, type, foil, rarity, or set, and sort the results. The count and a Clear button stay in view. Filtered cards still drag into pockets, and the filter stays while you flip pages.

## Import from ManaBox

### CSV (best option)

1. Open ManaBox.
2. Go to the **Collection** tab (or open one binder).
3. Tap the menu in the top-right corner and choose **Export**, then **CSV**.
4. In Virtual Binder, tap **Import cards** and choose that file.

The app reads the usual ManaBox columns: Binder Name, Binder Type, Name, Set code, Set name, Collector number, Foil (`normal` / `foil` / `etched`), Rarity, Quantity, ManaBox ID, Scryfall ID, Purchase price, Misprint, Altered, Signed, Condition, Language, Proxy, Purchase price currency, and Added. If a Scryfall ID is present, that exact printing is used. Otherwise the app asks Scryfall in batches of 75. A quantity greater than 1 becomes separate cards, one per copy. Purchase price, condition, language, and those flags are kept on each card and can be edited in the detail panel. Each binder shows a paid total and a Scryfall market total when prices are available.

When the file has a **Binder Name** column, **Keep ManaBox binders** is the default: one virtual binder is created per name, and decks (Binder Type = deck) get a Deck tag. You can still send everything to one binder or to the Inbox instead. If you import the same file again, the app offers to **Skip** copies you already have, **Update** them (refresh price, condition, and flags, keep the pocket), or **Add** them again.

### Text list

ManaBox can also export a deck or list as text (the same style as Magic Arena). You can paste it, or drop a `.txt` file. These lines all work:

```
4 Lightning Bolt
3 Verdant Catacombs (MH2) 260
1 Sol Ring (CMM) 410 *F*
```

`*F*` means foil, `*E*` means etched.

## Look and feel

The theme is dark by default. Use the ◐ button in the header to switch to a light theme. Animations stay on transform and opacity so page turns can stay smooth. If your device asks for less motion, page turns are instant and the foil sheen is still.

## Customize a binder (v2.2)

Each binder can have its own cover and page look, independent of the app theme.

- Open the binder's **⋯** menu and choose **Customize binder**, or set the look when you create a binder. A live preview updates as you change options.
- **Cover color:** a palette of presets (Vault X brown, black, charcoal, navy, royal blue, forest green, olive, burgundy, red, purple, teal, orange, sand, and white) plus a custom color picker. The color is used on the cover, the spine/edges, and the binder-list thumbnail. Text automatically switches between gold and dark ink so it stays readable on a light cover.
- **Cover finish:** leather texture, matte, or a carbon-fiber look.
- **Page style:** Light (the current cream paper), Dark gray (a very dark gray), or Black. Pocket sleeves, headers, page numbers, empty-pocket outlines, shadows, and the page-flip animation (both faces and the curl shading) follow this style. Changing the app's light/dark theme does not change the pages.
- The look is saved in this browser (IndexedDB) and included in a JSON backup. Older binders and older backups get the default look (Vault X brown leather, light pages).

## Backup

Export a JSON backup or a CSV spreadsheet from **Backup**. You can restore a JSON backup later. Cards you already had in version 1 stay in the same binders and pockets.

## Experimental photo scan

Photo recognition from the first version is still available under **Backup → Experimental photo scan**. It is slower and less accurate than ManaBox, which is why import is the main path now.

## Publishing on GitHub Pages

Push the files in this folder to a GitHub repository, then in the repo’s Settings → Pages, set the source to the branch that holds these files (usually `main`, folder `/`). The site will be at `https://YOUR_USER.github.io/REPO_NAME/`.

## Privacy

Card photos (if you use the experimental scanner) are processed in your browser. Lookups go to the free [Scryfall](https://scryfall.com) card database. Your collection never leaves this device unless you export a backup.

## 12-pocket binders (v2.2.1)

A 12-pocket page is **4 columns × 3 rows** (left to right, top to bottom), like a real Vault X 480. The page is wider than a 9-pocket page so the four cards across stay readable, including on a phone (the page fits the screen width). 9-pocket binders stay 3×3. Cards already in a 12-pocket binder keep the same pocket numbers.

## Naming pages (v2.1)

Tap or click a page title (e.g. "Page 12 · add a name"), type a name such as `Secret Lair – Bob Ross`, then press **Enter** or tap away to save. **Esc** cancels. The page number always stays: the header reads `Page 12 · Secret Lair – Bob Ross`. You can also use the page's **⋯** menu → *Rename page* / *Remove name*. Names are saved, shown in search results and Go to, and included in JSON/CSV backups (`page_name` column; a CSV with a `Page name` column restores them).
