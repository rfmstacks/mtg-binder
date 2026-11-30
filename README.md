# Virtual Binder

A virtual zip binder for a Magic: The Gathering collection. Flip the pages, see the cards in the same pockets as the real binder, then go open it at the right spot.

Works on phones, tablets, and computers. Everything is saved in this browser (IndexedDB). Use Backup to export a JSON or CSV copy.

This is a static site: no build step. Open `index.html` through a web host (GitHub Pages is perfect) or a local web server. Opening the file directly can block parts of the app.

## How to use

1. Create a binder. Give it a name, pick 360 or 480 cards (or a custom size), and choose 9 pockets (3×3) or 12 pockets (4 rows × 3 columns).
2. Import your collection from ManaBox (CSV or text), or paste a list. You can drop cards into a binder (pages fill in order) or into the Inbox, then drag them into pockets.
3. Open the binder. On a phone you see one page at a time. On a wider screen, or a tablet on its side, you see a two-page spread. Drag a page corner, swipe, tap the arrows, or use the keyboard arrows to flip — it follows your finger.
4. Long-press a card on a phone (or drag it on a computer) to move it. Drop it on a pocket to move or swap. Drag to the edge of the page to turn while you hold the card. There is also a Tap mode: tap a card, then tap a pocket. Undo is on the toolbar (and Ctrl+Z / ⌘Z).
5. Tap a card to edit it: name (with suggestions), printing, foil, condition, language, notes, or move it to another binder, page, or pocket.
6. Search for a card by name. The result shows the binder, the page, and the pocket. **Go to** opens the virtual binder on that page and highlights the card.

## Import from ManaBox

### CSV (best option)

1. Open ManaBox.
2. Go to the **Collection** tab (or open one binder).
3. Tap the menu in the top-right corner and choose **Export**, then **CSV**.
4. In Virtual Binder, tap **Import cards** and choose that file.

The app reads the usual ManaBox columns: Binder Name, Binder Type, Name, Set code, Set name, Collector number, Foil (`normal` / `foil` / `etched`), Rarity, Quantity, ManaBox ID, Scryfall ID, Purchase price, Misprint, Altered, Condition, Language, Purchase price currency, and Added. If a Scryfall ID is present, that exact printing is used. Otherwise the app asks Scryfall in batches of 75. A quantity greater than 1 becomes separate cards, one per copy.

You can send everything to one binder (starting at a page and pocket you choose), to the Inbox, or into binders named like the ones in the CSV.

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

## Backup

Export a JSON backup or a CSV spreadsheet from **Backup**. You can restore a JSON backup later. Cards you already had in version 1 stay in the same binders and pockets.

## Experimental photo scan

Photo recognition from the first version is still available under **Backup → Experimental photo scan**. It is slower and less accurate than ManaBox, which is why import is the main path now.

## Publishing on GitHub Pages

Push the files in this folder to a GitHub repository, then in the repo’s Settings → Pages, set the source to the branch that holds these files (usually `main`, folder `/`). The site will be at `https://YOUR_USER.github.io/REPO_NAME/`.

## Privacy

Card photos (if you use the experimental scanner) are processed in your browser. Lookups go to the free [Scryfall](https://scryfall.com) card database. Your collection never leaves this device unless you export a backup.
