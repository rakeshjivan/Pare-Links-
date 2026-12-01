# Pare Link Checker

Find the broken web links in a document, and exactly where each one sits.

1. Drop in a **PDF, Word (.docx), Excel (.xlsx) or PowerPoint (.pptx)** file, or click **Choose File…**.
2. Pare Link Checker finds every web link and opens each address once from your computer.
3. The broken ones are listed first, each with its location, the link text and the address.

## Where each link is reported

| File | Location | Picture of the spot |
|---|---|---|
| PDF | Page number, page title and link text (QR codes included) | Yes, with the link outlined in red |
| PowerPoint | Slide number, slide title and link text | No |
| Excel | Sheet and cell, such as `Prices!B14` | No |
| Word | Approximate page and nearest heading | No |

## QR codes

In PDFs, Pare Link Checker also scans every page for QR codes and checks the web address inside each one. A QR code is listed with its page and a picture of where it sits. If a QR code scans to one address while its clickable link goes to another, both are shown. QR codes that hold something other than a web address (plain text, contact details) are counted but not checked.

Word files don't store page numbers. Pare Link Checker uses the page breaks Word saved the last time it laid the document out, so treat Word page numbers as approximate.

## What the results mean

- **Broken**: 404, removed, the website address no longer exists, a page that loads but only says "page not found", or a YouTube video that has been deleted.
- **Other failures**: the site errored, timed out or couldn't be reached. Often temporary: use **Re-check Problems**.
- **Probably wrong**: the link opens but lands on the site's home page, or the video is private.
- **Could not verify**: the site blocks automated checks, so the result is unknown. Click **Open** to check it yourself.
- **Working**: opened normally.

Email and phone links, and links between pages of the same document, are not checked.

## Export

**Export** saves a report to share (HTML, with the pictures) or a spreadsheet (CSV).

## Privacy

The file is read on your computer and is never uploaded. The only network traffic is Pare Link Checker visiting the links themselves.

## Install

**Mac:** download `Pare-Link-Checker-mac.zip` from the latest release, unzip it, and drag **Pare Link Checker** into Applications. The first time you open it, right-click it and choose **Open**.

**Windows:** download `Pare-Link-Checker-Setup.exe` from the latest release and run it. Windows may show a "Windows protected your PC" notice because the installer isn't signed: click **More info**, then **Run anyway**.

Both versions update themselves.

## Browser version

There is also a version that runs in a web browser: https://rakeshjivan.github.io/Pare-Links-/

A web page isn't allowed to open other sites itself, so the browser version sends each link address to a small relay (a Cloudflare Worker, `relay/worker.js`), which opens it and reports back. The file you check is still read in your browser and never uploaded: only the link addresses go to the relay. Some sites refuse requests from the relay, so the browser version shows more "Could not verify" results than the Mac and Windows apps.

## How it is built

- `Sources/` is the Mac app (Swift). `windows/` is the Windows app (Electron), which shares its checking rules with the Mac app.
- Every change to the apps on `main` builds both on GitHub and publishes them together as a release.
- `web/` turns the Windows app's window into the browser version, which GitHub Pages publishes. `relay/worker.js` is the relay; it is deployed by pasting it into the Cloudflare dashboard.
