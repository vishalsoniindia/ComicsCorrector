# ComicsCorrector

A browser-only tool to fix up PDF documents (comics, scans, books) and export every page as an image.
No server, no uploads: everything runs locally in your browser, so it can be hosted for free on GitHub Pages.

Link : https://vishalsoniindia.github.io/ComicsCorrector/

## Features

| Feature | Where |
|---|---|
| **PDF → images** in the original page order (PNG / JPEG / WebP, 72–600 DPI), downloaded as a ZIP | top bar *⬇ Images ZIP* / *Export* tab |
| **Remove white (or black) borders** on all pages at once, with a live preview before applying | *Trim* tab |
| **Split double pages** (spreads) into two pages, left→right or right→left (manga) | *Split* tab |
| **Size checker**: groups pages by size, lists the pages that differ, and fixes them by *fit* (pad), *fill* (crop) or *stretch* | *Size* tab |
| **Delete** selected pages | *Pages* tab, `Del` |
| **Move** (drag & drop, left/right, start/end, to position), **copy / cut / paste**, **duplicate**, **insert** (blank page, images, pages from another PDF), **reverse**, **rotate** | *Pages* tab, top bar *Insert* |
| **Live preview** of the selected page: *Result* (all edits applied) or *Source* (original with crop, trim and split overlays) | right panel |
| **Undo / redo** for every edit | `Ctrl+Z` / `Ctrl+Shift+Z` |
| Export the edited document back to **PDF** | *⬇ PDF* |
| **Mobile friendly**: on phones a bottom bar switches between Tools / Pages / Preview; *Multi-select* lets you tap to select several pages; long-press a page and drag to reorder | all |

The ZIP always contains the pages in the order shown in the grid, named `prefix_001.jpg`, `prefix_002.jpg`, …

## Run locally

It is a static site, but ES modules need to be served over HTTP:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

## Deploy to GitHub Pages

1. Create a GitHub repository and push this folder to the `main` branch.
2. In the repository go to **Settings → Pages** and set **Source** to **GitHub Actions**.
3. The workflow in `.github/workflows/pages.yml` publishes the site on every push to `main`.
   Your app will be at `https://<user>.github.io/<repo>/`.

(Alternatively choose *Deploy from a branch → main / root*; the site has no build step.)

## Tech

* [pdf.js](https://mozilla.github.io/pdf.js/) – renders PDF pages
* [JSZip](https://stuk.github.io/jszip/) – builds the image ZIP
* [pdf-lib](https://pdf-lib.js.org/) – builds the exported PDF

Libraries are loaded from the jsDelivr CDN; no build tools are required.

## Notes

* Edits are non-destructive: each page keeps a reference to the original page plus crop / rotation / resize settings,
  so exporting at a higher DPI keeps full quality.
* Very large documents at high DPI need a lot of memory; export at 150–300 DPI for most comics.
