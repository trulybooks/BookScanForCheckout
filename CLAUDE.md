# 結帳掃描器 (BookScanForCheckout)

The checkout-desk tool for 真的書店. An operator enters an order — buyer name, invoice
carrier, and one row per book (ISBN and/or title) — and the app prices it against the shop's
catalogue, works out the store credit, and writes the order back to the checkout spreadsheet.

Mobile-friendly static web app. No backend and no plaintext secrets — TypeScript bundled with
esbuild, deployed as static files to GitHub Pages on every push to `main`.

## The flow, and why it's in this order

1. **Books** — ISBN and/or title per row, scan button per row. No buyer details here.
   May be left empty: an order can be goods only (owner, 2026-12-15).
2. **Goods** (其他商品, added 2026-12-15) — everything the shop sells that isn't a book, see
   below. Steppers per item, a search box, and hand-entered items for things not on the sheet.
   Going on with neither books nor goods is blocked here.
3. **Confirm** — candidates to pick (or, for a book the catalogue doesn't have, a form to fill
   in by hand — see below), totals and store credit, a cover photo per book, and only
   *then* the buyer's name, invoice carrier, payment method (required) and a free-text note. The shop wants the books and the money settled
   before asking who's paying. The name is validated on submit, not on lookup.
   The name is **pre-filled** (owner, 2026-12-15): the invoice carrier if one is entered,
   else `顧客` + 4 random digits (new per order). It follows the carrier while it is still the
   auto value (`nameIsAuto`); once staff type their own name it is left alone, and clearing
   it brings the auto value back.
4. **Done** — write result, and any cover photos not yet saved. If the write failed or can't
   be confirmed, the order is also drawn to a PNG (`receiptImage.ts`, plain canvas text —
   a page can't screenshot itself) and shown with a 存結帳資料截圖 button, so the sale isn't
   lost with the tab. The image is rendered *before* the button is tapped: saving goes through
   the same share sheet as the covers and must start inside the tap. 開始下一單 asks first while
   it is unsaved.

Every screen has its back/next buttons **both under the heading and at the bottom**, plus a
1-2-3 step indicator (owner asked for them to be prominent and easy to find). The buttons
are bound by `data-nav`, not id, because each exists twice; the two submit buttons are kept
in the same state through `submitButtons()`.

The 1-2-3 steps are **buttons** (owner, 2026-12-22): `goToStep` jumps there, running the same
checks as 下一步 (jumping 1→3 is lookup then goods→review, stopping wherever a check fails).
Done has no steps — a way back to Confirm would let the order be submitted twice.

**Warnings pop up** in `#modal-alert` (`showAlert`), not as red text in the page — staff missed
those (owner, 2026-12-22). Not `alert()`/`confirm()`: each modal button is a fresh tap, so
仍要送出 can still open the share sheet.

**The invoice carrier is shown so 0 and O can be told apart**: monospace with a slashed zero
(`.input-mono` / `.mono`, also on Done and the receipt image), typed letters are uppercased,
and when it contains a 0 or O the characters are spelled out under the field with 數字/字母.

### Goods (`goods.ts`)

Source: the owner's goods sheet, tab `gid=975284688` (its first row says it is the tab "給結帳
系統抓"), fetched as CSV like the catalogue. It is a sheet laid out for people, with no usable
header row and sub-heading rows in between (`庫存 / 12/11 進 / 銷售統計`), so it is read **by
position**: A category, B 品號, C 品名, D 售價 (`NT$110`). A row counts only with a code, a
name and a positive whole price. Zero items parsed throws — a moved column should be loud.
Columns E+ are the owner's stock tracking; the app never reads or writes them.

A goods line rides the same `CatalogBook` shape with `isGoods: true` (`isbn` = 品號,
`condition` = category, never used), so pricing, the sheet write, the Done screen and the
receipt image all work unchanged. In the checkout sheet a goods row gets 品號 in **F (ISBN)**
and the name in G — owner's choice, so the manager can match it back to the goods sheet.
Hand-entered goods have no code, F stays empty. Goods count toward the total
(`goodsSubtotal`) but **never toward the store-credit threshold**, which is used books only.
No cover photo for goods. No extra note mark either.

### Books the catalogue doesn't have

They are **not dropped**. Stock sometimes reaches the shelf before it reaches the catalogue
sheet, and the sale still has to be recorded. A row with no match gets `BookRow.manual`: price
required (whole NT$, 1–100000) and **title or ISBN — either one is enough**. Whichever was typed
or scanned on the first screen is pre-filled and the other is left for the manager to complete
in the sheet later; both fields are marked only while both are empty. A row with only an ISBN
has an empty 商品 cell, which is fine: the `.gs` treats a row as taken if *either* ISBN or 商品
is filled, so the next order can't overwrite it. The Done screen shows `ISBN …` in place of a
missing title. New/used defaults to new — the same rule as before for anything not marked
舊書 — and it counts toward the store-credit threshold if marked used. Until the price and
one of title/ISBN are valid the row isn't counted and submit stays disabled (還有 N 本資料未填完). Typing updates totals without
re-rendering, so the cursor stays put; `:invalid` styling shows which field is missing.
Manual rows are written to the sheet exactly like catalogue books, and show as `新書・手動` /
`舊書・手動` on the Done screen. Going back and looking up again keeps what was filled in.

### Cover photos (`coverPhoto.ts`)

The owner keeps a photo of every sold book's cover, on the phone only. Nothing is uploaded or
processed. Two browser limits shape it:

- A web page can't launch the iOS Camera app. `<input type=file accept=image/* capture=environment>`
  opens the system camera directly, which is as close as it gets. One input is shared by all rows.
- A photo taken that way is **not** in the Photos library — it's just a file handed to the page,
  and a page can't write to Photos silently. Saving goes through `navigator.share` with **all
  of the order's photos at once** (the share sheet offers 儲存 N 張影像). The tap on 儲存影像 is
  iOS's own confirmation and can't be skipped.
- `navigator.share` only works right after a user tap. So the submit button — labelled
  送出並存 N 張封面 when there are photos — opens the share sheet **first, before any await**,
  and only then writes the order. Writing first would let the network request expire the
  gesture and iOS would refuse the share. Calling it from the camera input's `change` event
  fails for the same reason.
- `submitting` guards the gap while the share sheet is open: the button isn't disabled yet,
  and a double tap would otherwise write the order twice.
- Cancelling the share sheet still submits the order. The Done screen then offers one
  存全部 N 張封面 button — never a way back to Confirm, whose submit would write the order again
  — and 開始下一單 asks before discarding unsaved photos.
- Browsers that can't share files fall back to downloading each photo.
- A sellable book without a cover photo is flagged on Confirm, and submit pops up
  「第 2 本還沒拍封面」 with 回去拍 / 仍要送出. Not `confirm()`: a dialog left open longer than
  iOS's gesture window would make the following share call fail; the in-page modal's button is
  a new tap.
- **Thumbnails are made once, at 240px** (`makeThumbnail`). Showing the original photo in a
  56px `<img>` still decodes all 12–48 MP of it, on every re-render; a few covers in, iOS
  killed and reloaded the tab and the order was lost. Saving still shares the original file.

## Where the data lives

Two different Google Sheets, and they are reached in two different ways.

**Reading the catalogue** (`catalog.ts`) — the same sheet the website's `all-books` page is
generated from (`truly-bookstore/python_script/script_all_books_list.py` reads it too). The
browser fetches its CSV export directly, because **that URL does send
`access-control-allow-origin: *`** — unlike the website itself, which is on Netlify with no
CORS headers at all. So no build-time catalogue snapshot is needed and prices are never stale.
Roughly 968 rows / 394KB, held in memory and scanned linearly; no index is warranted.

Columns used: `書名`, `ISBN`, `作者`, `定價`, `現場書籍狀態`. If the shop renames one,
`toRecords` throws by design — a silently missing `定價` column would print a bill where
every book costs nothing.

**`現場書籍狀態` is the new/used field**, not `銷售`. `銷售` holds sales channels and also
contains the string "新書", which makes it an easy and expensive thing to grab by mistake.
Only the exact value `舊書` counts as used; 無書 / 非賣 / 借出 / blank are all treated as new
(the shop's call).

**Writing the order** (`sheet.ts` + `apps_script/checkout_append.gs`) — a Google Apps Script
Web App, because the CSV export is read-only. The two files are one contract; changing the
payload means changing both.

## Things about the checkout sheet that will bite

- **The header is on row 2**, and data starts on row 3.
- **Rows below the data are pre-filled** with 訂單編號, 購買日期, 數量, 付款方式 and more, by
  formula. So `getLastRow() + 1` lands a hundred rows past where the order belongs. The script
  finds the first row where **both ISBN and 商品 are empty** instead.
- Columns written: 購買日期 (B), 姓名 (C), 會員編號/發票 (D), ISBN (F), 商品 (G),
  數量 (H), 單價 (I), 付款方式 (M), 備註 (P). Everything except ISBN/商品/數量/單價 belongs to the order, so it
  repeats on every row of the order — the shop reads any single row and knows whose it was.
- **訂單編號 (A) is not written** (API v4, 2026-11-21). The manager computes it with a sheet
  formula; the script used to generate `TB`+yymmdd+seq itself, the manager couldn't follow how
  and once saw it go wrong, and writing a value would overwrite the formula. Don't add it back.
- **購買日期 is generated by the Apps Script**, in **Asia/Taipei** time, inside a `LockService`
  lock so two tills can't take the same blank rows.
- 付款方式 must be one of `PAYMENT_OPTIONS` — spelled exactly as in the sheet's own column,
  including the space in `台灣 Pay`. The list lives in `sheet.ts` (the dropdown is built from
  it) and again in the `.gs`; change both together.
- Writing a value replaces whatever formula was in that cell. That's fine for per-row
  formulas, but in a column filled by an `ARRAYFORMULA` it breaks the whole column, so the
  script checks B/H/M/P first and refuses the order if it finds one. `testConnection()`
  reports the next rows, the names in `PASSWORDS` (never the passwords), and whether the
  target cells hold formulas.
- **Every text cell is written with `writeText_`** — 姓名, carrier, ISBN/品號, 商品, 備註. It sets
  `@` format and writes a `RichTextValue`, which Sheets always stores as literal text, so a
  name or goods title typed as `=IMPORTXML(…)` is shown, never evaluated (formula injection).
  `setValue` on an `=`-string makes a formula even in an `@` cell, so don't go back to it.
- **Writes are batched per run of consecutive rows** (`contiguousRuns_`, `writeTexts_`), not
  cell by cell. v5 as first shipped made ~15 calls per book (format + rich text per cell) and
  orders became slow enough to fail on the till (2026-12-22). Blocks containing an empty text
  fall back to per-cell `writeText_`, so empty cells are left untouched exactly as before. The
  ARRAYFORMULA check reads one block, and only down to the last row being written — a spill
  only extends downward.
- **Store credit goes into 備註 automatically**, as `贈 300 元購書金編號 61222300007` (spaces
  around the amount, owner 2026-12-15).
- **The voucher number is generated by the `.gs`** (v6, owner 2026-12-22): Taipei date
  `yyyyMMdd` last five digits + the credit amount, `100` or `300` + serial padded to
  three digits. (v6 and v7 wrongly used the spending threshold, 300/600; fixed in v8 to match
  the manager's own numbers on the voucher tab.) The serials live in the same spreadsheet, tab `gid=826595016`: **A1** is the next
  free serial for credit 100, **B1** for credit 300. Read and incremented inside the write lock,
  incremented only after the rows are written. If the cell is blank, not a whole number or the
  tab is gone, the order is **still written** — the note ends at 編號, the response carries a
  warning, and the manager fills the number in by hand as before. Done shows the number in big
  type so it can be copied onto the paper voucher.
- **The note is assembled by the `.gs`**: operator's note → `結帳：<name>` → credit text,
  joined with `；`. The payload sends `note` (what the operator typed) and `credit` (0/100/300)
  separately — plus `creditNote`, which only a v5 deployment reads; the cashier's name comes from the password, server-side, so the till can't
  claim to be someone else. Credit is always **last** so the manager types the number
  straight at the end of the cell; the operator's part is cut to 400 characters first so it
  can't push the credit text out. The response carries the final `note`, which the Done
  screen shows; on a failed write the browser rebuilds it with the same rule (`composeNote`)
  for the receipt image.
- **Manually entered books get no extra mark** — they carry the same order note as every other
  row. They used to get `進貨無此書` via `item.note` (API v3); the owner asked to drop it on
  2026-12-15, and v5 dropped `item.note` altogether.

- **The carrier is written as text.** It starts with `/`, which Google otherwise takes for the
  start of a formula and renders as `#ERROR!`.
- **Never write 金額 (J).** It is a formula, 數量 × 單價 — filling 數量 and 單價 makes it compute
  on its own, and writing a value there destroys it for that row. So the payload's `price` is
  always the unit price, never price × quantity.
- 數量 is set per book on the Confirm screen (default 1, 1–99). One book bought twice is one row
  with 數量 2, not two rows. Both totals and the store-credit threshold count every copy.
  The `.gs` validates every quantity before writing anything, so a bad one rejects the whole
  order rather than half-writing it.
- **API version handshake.** The `.gs` returns `apiVersion`; `sheet.ts` requires a minimum.
  A stale deployment would otherwise silently ignore new fields — every book recorded as
  quantity 1, say — and the till would show success. Bump both whenever the payload changes.
  Below version 2 is an error that says the books *were* written and must not be resubmitted.
  Versions 2–3 wrote everything that matters, so the order shows as done with yellow warnings:
  v2 ignores per-item notes (unused now), and anything below v4 overwrote column A's formula.
  **v5 (2026-12-15) is required** (`REQUIRED_API_VERSION`): passwords from Script Properties,
  the note assembled server-side, and 購買日期 with the time, `yyyy/MM/dd HH:mm`, with that
  cell's number format set to match (a date-only column format would hide the time). An older
  deployment doesn't know the passwords and answers 密鑰不符, which the till explains.
  **v6 (2026-12-22) is required** for login: voucher numbers. A v5 deployment still writes the
  order (credit text from `creditNote`, no number), so submit shows it as done with a yellow
  warning.
  **v7 (2026-12-26)** has the same payload; the till still requires only 6. A tab left open since
  before v6 sends `creditNote` but no `credit`; v6 read that as 0 and silently dropped the
  voucher (rows missing it on 12-25 and 12-26; the cause is inferred, but reproduced with an old
  payload). v7 falls back to the amount in `creditNote` (`creditFrom_`). The handshake only
  catches an old `.gs`, never an old *page* — so a `.gs` change must keep accepting old payloads.
- **The page updates itself** (`reloadIfOutdated`): on becoming visible and on 開始下一單 it
  compares its own `bundle.js?v=` with the live `index.html` and reloads if they differ, only
  while the order is completely empty.
- ISBN is written with a text number format. Without it Google turns a 13-digit ISBN into
  `9.78986E+12`.

## Login (passwords, 2026-12-15)

Staff no longer paste the `/exec` URL and a shared secret. The owner sets one password per
person; the till asks for it once and remembers it.

- **The URL is encrypted into the page.** `tools/make-access.mjs` (run by the owner in their
  own Terminal — it asks for names and passwords with hidden input, reads the URL from the
  clipboard, never takes either as an argument) encrypts the URL once per password into
  `src/access.ts`: PBKDF2-SHA256, 600 000 iterations, one shared salt → AES-256-GCM. `--add`
  appends without invalidating the others. The tool writes no plaintext file; it leaves the
  `PASSWORDS` JSON on the clipboard for pasting into Script Properties. **Claude never sees
  the passwords or the URL** — don't ask for them; only `src/access.ts` gets committed.
- **Script Properties hold the secrets**: `SPREADSHEET_ID` and `PASSWORDS`
  (`{"password":"name"}`). Pasting a new `.gs` no longer wipes anything — the 11-20
  密鑰不符 incident was most likely a re-typed `SHARED_SECRET` during exactly that routine.
- Login (`vault.ts` `unlockUrl`) decrypts the URL, then calls `doGet` to ask the `.gs` whether
  the password is still valid and whose it is; only then is anything stored (`localStorage`:
  URL, password, name). Decrypting only proves the password was once issued — **revoking is
  deleting it from `PASSWORDS`**, effective on the next request.
- Normalisation is the same in three places (`normalizePassword` in `vault.ts`,
  `normalizePassword_` in the `.gs`, the tool): NFKC, lowercase, drop whitespace, `-` and
  zero-width characters. Change all three together. Chinese passwords work.
- **Minimum length is 6 — the owner's choice, against advice.** The encrypted blobs are
  public, so a 6-character password can be guessed offline in hours to days (no rate limit
  applies offline); a guessed password can write until it's removed from `PASSWORDS`. The
  alternative offered was to leave the URL public and rate-limit guesses in the `.gs`.
- No password at all: the till still prices orders but can't write; submit explains and the
  receipt image is offered. The ⚙️ chip in the header shows who is logged in.
- Don't tell staff to open `/exec` in a browser to test: a phone signed into several Google
  accounts loops on redirects. 測試連線 uses `fetch`, which sends no Google cookies.

## Security posture — read before changing anything here

This is a public static page talking to a public Apps Script endpoint. That shape **cannot
have strong authentication**, so the design is about limiting blast radius, and a few rules
hold it together:

- **No spreadsheet ID for the checkout sheet lives in this repo.** It is filled in inside the
  Apps Script project, which sits in the shop's own Google account. It was committed here once
  by mistake; the sheet is readable by anyone with the link and carries 姓名, 信箱, 會員編號 and
  成本, so publishing the ID in a public repo exposed customer data. Treat that ID as leaked
  (it is in this repo's git history) — the real remedy is the sheet's sharing setting.
- **The Web App URL and the passwords never enter the repo in plain text.** The URL is in
  `src/access.ts` only encrypted (see Login); passwords live in Script Properties and in each
  till's `localStorage`.
- **The catalogue sheet ID is unavoidably public** (`catalog.ts`) — the browser fetches it
  directly. That sheet carries 庫存數量 and 累積銷售, which the website doesn't publish. Any
  client-side design has this property; moving it would mean adding a backend.
- `checkout_append.gs` **fails closed**: a missing or unparsable `SPREADSHEET_ID` /
  `PASSWORDS` property throws rather than running, so a half-configured deploy can't become
  an open endpoint.
- The write path can only **append**. `findWritableRows_` takes rows where ISBN and 商品 are
  both empty, so existing orders are never overwritten, nothing is deleted, and no sheet
  content is returned to the caller. A leaked credential means junk rows, not data loss or
  data theft.

There is no `testAppend()` any more. It wrote a row into the live sales ledger and asked the
operator to delete it afterwards — the production ledger is not a test fixture. `testConnection()`
replaces it and only reports which rows would be used.

## Store credit

`pricing.ts`. Tiers are on the **used-book subtotal for the whole order** — not per book, and
new books don't count toward the threshold. Only the highest tier applies and **600 is the
ceiling**: 300–599 gives 100, 600 and above gives 300, however much more is spent. It is
credit, not a discount: the amount payable is unaffected.

## The POST can't use application/json

`application/json` triggers a CORS preflight, which Apps Script Web Apps don't answer, so the
request fails outright. The body is still JSON but the content type is `text/plain`, which
makes it a simple request. Apps Script parses it the same way.

The response *is* usually readable — Apps Script redirects to script.googleusercontent.com,
which sends `Access-Control-Allow-Origin: *` — so a write can genuinely be confirmed, and for
a till that matters. When the read is blocked anyway, `submitOrder` returns `unconfirmed`
rather than pretending: the request did go out (CORS blocks reading the response, not sending
it), so **it must not be retried** — that would write the order twice. The operator is told to
check the sheet.

## Scanning

`scanner.ts` is inherited from the customer-facing scanner and its camera comments still
apply — read them before touching it. One addition here: `ScanTarget` switches both the barcode
formats and the validator, because the till scans two unrelated things. ISBNs are EAN-13 and
friends; **invoice carriers are Code 39** (`/` plus 7 characters). Decoding both at once invites
misreads, e.g. a carrier whose payload happens to be 8 digits.

**Barcodes on a tight white label over a coloured cover need a second pass** (`labelCrop.ts`).
EAN-13 requires a quiet zone either side; some publishers print the code on a small white label
that leaves about two modules before a mid-tone cover begins, and zxing rejects it. Cropping so
the image edge sits on the label edge makes zxing accept it, so when a frame decodes nothing the
loop finds the label's left/right edges and retries on just that rectangle. It changes no
pixels — contrast-curve preprocessing was tried and produced checksum-valid **wrong** ISBNs.
Tested on `掃描失敗的條碼/isbn_fail.jpg` (9786263615250, green cover) at several framings and
scales, on frames with no barcode (nothing read), and on 300 degraded synthetic EAN-13s
(274 retried, 0 misreads).

**The carrier format must be `Code39Std`, not `Code39`.** Plain `Code39` lets zxing also try
Full ASCII (extended) mode, which treats `/A`–`/O` and `/Z` as escape pairs for punctuation:
`/CFVXNN5` came back as `#FVXNN5` and the validator rejected it, so on the phone the carrier
simply never scanned. In a carrier the `/` is a literal slash. Found with real screenshots of
failed scans.

The scan view is height-capped (`--scan-video-max-h` on `.scan-card`) because phone cameras
deliver portrait frames, and at full width the video pushed the cancel button off the screen.
The video keeps its full width and natural aspect; the wrapper clips the top and bottom and
flex-centres it, so what shows is the middle band. The scan box lives in an inner element that
is exactly the full video, so its percentages still map onto the decoded region — and on short
screens the scan loop shrinks both the box and the decoded crop to fit the visible band.
Shrinking the whole video to fit was tried first and left wide black bars; it looked wrong on a
phone. Don't use `object-fit: cover` on the video itself either: the box would stop matching.

**The checkout app closes the scanner when the page is hidden** (`visibilitychange` / `pagehide`
in `app.ts`). `scanner.ts`'s comments assume someone does — the customer scanner did — but
this app never had it until 2026-12-22, so a scan left open while the phone was locked kept
the camera and the decode loop alive in the background. (This was not
what made the page flash and never load; see the next paragraph.)

**The cover input must keep `autocomplete="off"`, and its value is cleared as soon as the file is
read.** This was the endless black/white flashing staff reported in Quiche and Safari (root cause
found 2026-12-26). WebKit saves form state per tab, including the path of the photo in a file
input. When iOS discards the tab and the browser reloads it, the new process tries to restore
that file, has no permission for it, and WebKit kills the process; the browser reloads, and it
dies again, about three times a second. Reload doesn't help because it is the same tab's state.
Reproduced in macOS WKWebView: pick a photo, kill the web process, reload → dies forever; without
a photo, or with this fix, one reload and it is fine. A tab already looping recovers once the
fixed HTML is live.

Google Fonts load **without blocking render** (`media="print"` → `onload` sets `all`): on a
slow connection the page shows in system fonts instead of staying blank.

**Carrier mode zooms to 2× where the browser supports `zoom`.** People hold the small carrier
card very close, inside the minimum focus distance of recent iPhones' main camera, and the bars
blur past what any decoder setting recovers (`掃描失敗的條碼/image.jpg`, ten option sets tried).
Zooming makes them hold it further back. ISBN mode is left at 1×; it already scans well.

## Commands

```bash
npm install
npm run build   # esbuild bundle to dist/bundle.js + copy zxing_reader.wasm
npm run watch   # same, with --watch
npm run serve   # http-server on :8080
```

No test suite or linter is configured.

## Architecture

Four files, and only one of them is doing real work:

- `src/scanner.ts` — the whole point of the app. getUserMedia → crop the central scan region
  of each frame → decode with zxing-wasm. **Don't casually refactor this**; the cropping and
  the choice of zxing-wasm over JS decoders were both arrived at by testing against real
  photos and real iOS devices (see the comments in the file).
- `src/app.ts` — ~150 lines of glue: start the camera, on a decode open the book page.
- `src/utils.ts` — toast + modal helpers.
- `index.html` / `styles.css` — one screen.

There is no state. Nothing is persisted, nothing is sent anywhere.

## Key design decision: the app is a redirector, not a database

Earlier versions of this repo were a collection manager — books saved into named collections
in localStorage, CSV export, and opt-in sync of scanned ISBNs to a Google Sheet through an
Apps Script Web App. **All of that was deliberately removed.** The app's job is now: scan →
open the book's page on the website. If you find references to collections, `bookScan_*`
localStorage keys, CSV export, or Apps Script sync anywhere in this repo, they are stale docs,
not features to restore.

Consequences worth knowing:

- There is still **no book-metadata API call** — no Google Books, no OpenLibrary. There never
  needs to be one: the website's book page *is* the metadata. (This was already true before
  the rewrite; Google cut the keyless quota to zero and the lookup was removed in `45e73e1`.)
- The barcode is the only key. The URL is
  `https://trulybookstore.in-common.tw/books/book-<barcode>/` — no `index.html` needed, it
  returns 200 either way. Series members each have their own `book-` page, so series need no
  special handling. Not every barcode is an ISBN (the catalog contains EAN-13s like
  `4711488873708`), which is why `scanner.ts` accepts any 13-digit code, not just `978/979`.

## The app cannot know whether a book page exists

The website is hosted on **Netlify and sends no CORS headers**. A cross-origin `fetch` from
this app can't read the response status, and `mode: 'no-cors'` yields an opaque response where
200 and 404 are indistinguishable. So there is no way to check from the browser whether a
scanned barcode has a page.

The deliberate answer is: **don't check — just open the URL, and let the website's own 404
page explain the miss.** `truly-bookstore/404.html` is styled to match the site and says "這本
書還不在我們的書單裡" with a link to the book list. Netlify serves it for any missing path.

Two things follow from this, and both have bitten:

- **`404.html` must use absolute asset paths** (`/css/style.css`, `/img/logo.png`). Netlify
  serves that one file for *any* missing path, so a relative `css/style.css` resolves against
  e.g. `/books/book-9999999999999/` and 404s in turn.
- A build-time manifest of valid ISBNs was considered and rejected — it would go stale between
  this repo's deploys and the website's monthly regeneration cron, for a check the 404 page
  already handles.

## Opening the book page: an overlay, because navigating away kept breaking

The book page is shown **in an iframe overlay on the scanner page**. Nothing navigates. Two
earlier designs were tried on real phones and both failed, so don't "simplify" back to either:

- **`window.open` in a new tab.** The scan callback comes from an async decode loop, which
  browsers don't count as a user gesture, so iOS Safari blocked it as a popup and showed a
  warning; the reader had to tap a fallback link to get through.
- **`location.assign` in the same tab.** No popup warning, but WebKit treats a gesture-less
  navigation shortly after load as a *client redirect* and **replaces** the current history
  entry instead of pushing one. The scanner's entry got eaten, so back skipped past it to
  whatever preceded the app. A camera-decoded barcode is never a gesture, so this path always
  qualifies. A defensive `history.pushState` before navigating was tried; the overlay replaced
  it before it could be judged on a phone.

The overlay has neither failure mode, and it's faster: the camera never stops, so closing puts
you straight back to scanning. Framing is safe to rely on — the site sends no
`X-Frame-Options` and no CSP `frame-ancestors`, and neither the book pages nor `js/script.js`
contain frame-busting code (re-check if that ever changes).

How it holds together:

- **✕ closes the overlay directly.** It used to call `history.back()` and let the popstate
  handler do the closing, so both routes shared a path — but the popstate didn't arrive on a
  real phone and only the iframe got cleared, leaving the card on screen. Closing happens once
  per book; it can't depend on an event turning up.
- Opening pushes a history entry so the phone's back gesture **closes the overlay** instead of
  leaving the app. Closing does *not* reclaim that entry — trying to (a `history.back()` in
  the close path) raced with the next `pushState` and broke the back gesture entirely. Instead
  `pushedHistory` makes sure at most one entry is outstanding, so they never pile up. Only
  popstate clears the flag, because only then has the browser actually consumed the entry.
- **The iframe is created and removed, never re-`src`-ed.** Every iframe navigation adds a
  joint-session-history entry — one to open, another to reset to `about:blank` — so back walked
  those instead of closing the overlay. Removing the element drops its history with it, and a
  fresh iframe's first load adds nothing, which keeps the only entry the one we pushed
  ourselves. It also stops the embedded page and frees its memory.
- Tapping the scrim closes too, matching the site's other modals; clicks inside the card don't.
- The overlay pauses decoding but **keeps the camera stream** (`pauseScanning` /
  `resumeScanning`). Stopping the camera outright would mean renegotiating `getUserMedia` on
  every close — half a second of dead time before the next book can be scanned.
- The "last scanned" link goes through the overlay as well. Letting it navigate would drag the
  history problem back in through a side door.

### `ScannerService.armed`

The scanner reports nothing until it has seen **one frame containing no barcode**. Otherwise,
resuming with the camera still pointed at the book you just scanned reopens it immediately.

Don't replace this with "remember the last barcode and skip re-scans of the same code", which
is what it used to be. It failed twice over: many books here carry a second barcode beside the
ISBN (`471…` internal codes), and the wide scan region catches whichever, so the codes alternate
and the check never matches; and it made rescanning a book on purpose impossible. `armed`
ignores the code entirely — move the camera away and back and anything scans again.

### Concurrent starts will break `armed` if you let them

`isScanning` only becomes true after awaiting `getUserMedia` and `video.play()`, so two callers
arriving during those awaits both saw it false and both started a camera. That leaked streams,
and — the part that actually bit — ran **two scan loops sharing one `armed` flag**, where one
sets it on a clear frame and the other consumes it on the next, so the gate silently stopped
holding. `pageshow` and `visibilitychange` both fire on return, which is exactly that case.

`isStarting` (set synchronously) blocks re-entry, and `startGeneration` retires superseded scan
loops and discards a stream acquired after a stop. Starting while already running returns
quietly rather than throwing — the old throw surfaced as a camera error with a "start camera"
button on a scanner that was working fine.

### What can and cannot be tested here

Headless Chrome never advances far enough under its virtual clock to decode a barcode, load the
wasm, or fire the overlay iframe's `load` event, so end-to-end scanning can't be verified
locally. What works, and is worth redoing after changes:

- Replay Y4M frames through the real decoder in Node and run the `armed` state machine over the
  results — barcode in every frame must never fire, blank-then-barcode must fire exactly once.
- Stub `getUserMedia` with `canvas.captureStream()` and a delay, then fire the return events
  during that window and count cameras opened — it must stay at one.
- Drive the overlay through manual entry and assert all four behaviours: ✕ closes it
  synchronously, the back gesture closes it, the scrim closes it, a click inside the card does
  not — and that `location` never changes and the history depth stays at +1 across repeated
  open/close cycles. Point the iframe at a local page while testing; four real remote loads
  hang headless Chrome.

## Key design decision: the UI follows the truly-bookstore website

The interface deliberately mirrors the 真的書店 website (`../truly-bookstore`), whose design
system is documented in that repo's `DESIGN_GUIDE.md` — that file is the source of truth for
colors, type, radii, and motion, not this app. What's mirrored:

- The 5 custom colors from the site's `tailwind.config` (`js/script.js`): `primary #4A403A`,
  `secondary #6B5E55`, `accent #8C7B6C`, `light #F9F7F2`, `deco #D4C5B0`, plus the background
  scale `#F9F7F2 → #F2EFE9 → #FFFFFF → #4A403A → #3E3530` and the `#E5E0D8` border color.
  They live as CSS custom properties at the top of `styles.css`. **Don't invent new colors.**
- Noto Serif TC for headings, Noto Sans TC for body/UI (loaded from Google Fonts).
- **Buttons are always `border-radius: 9999px`, cards/inputs always `2px`** — this is a hard
  rule on the site (`rounded-full` vs `rounded-sm`), not a preference.
- The modal shell: `rgba(0,0,0,.8)` + `backdrop-filter: blur(12px)` scrim, `--light` card,
  `scale(.95) → scale(1)`, and **all modal transitions are 300ms** (the site reserves 500ms
  for photo hovers only).
- Eyebrow labels (`.eyebrow`): uppercase English, `letter-spacing: .25em`, `--accent`.
- Only the `sm/md/lg` breakpoints.

`styles.css` is hand-written rather than Tailwind CDN like the site. That's deliberate: this
is a single-page app whose scanner view can't tolerate the flash-of-unstyled-content that
`DESIGN_GUIDE.md` itself records Tailwind CDN causing. The values are copied, the delivery
mechanism isn't. (`truly-bookstore/404.html` *does* use the CDN, because it lives in that repo
and matches its siblings.)

UI copy is Traditional Chinese, matching the site.

**If the website's design system changes, `DESIGN_GUIDE.md` is what to re-read** — the CSS
comments in `styles.css` cite the specific sections each rule comes from.
