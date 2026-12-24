# PDF Scan for iPhone

Scan pages with the camera and save them as PDF documents. A web app: open it in Safari, then
Share › Add to Home Screen. Everything happens on the phone. Photos and documents never leave
it, except when you share them yourself.

- Live page outline, draggable corners with a magnifier, straightening, edge clean-up
- Colour, Grey and Black & white, with Dark, Light and Gamma sliders and a histogram
- Suggests a name from the page title (German and English)
- Opens PDFs made by other programs too, also locked ones
- Folders, rename, move, share or save to Files
- Works offline once opened

Documents are stored in the app's own storage on the phone. Deleting the app from the Home Screen
deletes them too, so keep a copy of anything important in Files.

## Development

Plain HTML, CSS and JavaScript modules, no build step. Serve the folder over HTTP and open
`tests/unit.html` for the checks of the parts, or `tests/e2e.html` in a browser with a camera (or a
fake one) for a run through the whole app.

When releasing, change `VERSION` in `sw.js`, so installed copies fetch the new files.

## Third-party code

- [OpenCV.js](https://opencv.org) 4.10.0, Apache License 2.0: `vendor/opencv.js`
- [Tesseract.js](https://github.com/naptha/tesseract.js) 7.0.0 and tesseract.js-core 7.0.0,
  Apache License 2.0: `vendor/tesseract/`
- [PDF.js](https://github.com/mozilla/pdf.js) 5.7.284 (legacy build), Apache License 2.0, with the
  decoders, fonts and character maps it comes with (licences next to them): `vendor/pdfjs/`. The
  sample files in `tests/pdfs/` are from its tests.
- Tesseract language data (`deu`, `eng`, 4.0.0 best_int), Apache License 2.0:
  `vendor/tesseract/lang/`
