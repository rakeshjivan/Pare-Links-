# Pare Link Checker

Find the broken web links in a document, and exactly where each one sits.

1. Drop in a **PDF, Word (.docx), Excel (.xlsx) or PowerPoint (.pptx)** file, or click **Choose File…**.
2. Pare Link Checker finds every web link and opens each address once from your Mac.
3. The broken ones are listed first, each with its location, the link text and the address.

## Where each link is reported

| File | Location | Picture of the spot |
|---|---|---|
| PDF | Page number, page title and link text | Yes, with the link outlined in red |
| PowerPoint | Slide number, slide title and link text | No |
| Excel | Sheet and cell, such as `Prices!B14` | No |
| Word | Approximate page and nearest heading | No |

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

The file is read on your Mac and is never uploaded. The only network traffic is Pare Link Checker visiting the links themselves.

## Install

Download `Pare-Link-Checker-mac.zip` from the latest release, unzip it, and drag **Pare Link Checker** into Applications. The first time you open it, right-click it and choose **Open**. It updates itself.
