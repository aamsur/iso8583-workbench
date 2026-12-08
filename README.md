# ISO8583 Workbench

Desktop app to compose, send and decode ISO 8583 (1987) messages over TCP. Rust + Tauri 2, plain JavaScript UI (no bundler).

![ISO8583 Workbench: composing an echo test (0800 / 301), with the exact bytes and the field breakdown](docs/screenshot.png)

Wire format: ASCII. MTI as 4 digits, bitmaps as hex text (16 characters, 32 with a secondary bitmap), length prefixes as decimal
digits, plus an optional message length header. The unit tests compare messages byte for byte against a reference codec.

## Run

```sh
cargo run                # development
cargo build --release    # optimised binary
cargo test               # codec tests
```

Needs the usual Tauri 2 Linux libraries (`webkit2gtk-4.1`, GTK 3).

## Install and release

Releases ship as a `.deb` (Ubuntu 22.04 and newer): `sudo apt install ./iso8583-workbench_<version>_amd64.deb`, then start **ISO8583 Workbench** from the menu or run `iso8583-workbench`.

Publishing a GitHub Release (tag like `v0.1.2`) runs `.github/workflows/release.yml`: it runs the tests, builds the release binary,
packages it with `cargo-deb` and attaches the `.deb` to the release. The tag becomes the package version and the version shown in Help > About.
The workflow can also be started by hand (Actions > Release > Run workflow); that only produces the `.deb` as a workflow artifact.

## Using it

- **Fields**: set the MTI and add data elements (DE). Bitmap, length prefixes and padding are generated. The bar under the title
  shows the exact bytes that will be sent (text or hex); the **Message** tab breaks them down field by field, or as a colour-coded hex dump.
- **Connection**: host, port, length header (4-digit ASCII / 2-byte binary / none), timeouts, *send sign-on first* (0800 on the same
  connection), auto-padding, TCP test, next STAN.
- **Session tab**: choose *No sign-on*, *Sign on at every Send* or *Keep one connection open*, see the connection state, and edit the sign-on message (MTI and fields) with a preview of the bytes. The sign-on fields are greyed out when the mode does not send them.
- **Hold the connection** (Session tab, *Keep one connection open*): the first Send opens the connection and signs on;
  later Sends reuse it and skip the sign-on, so the host sees one session. *Connect now* / *Disconnect* open and close it by hand.
  The status bar shows the held connection. If something arrives on the connection before a send (a late answer to an earlier
  message) it is shown in the Timeline instead of being thrown away. After 3 requests in a row without an answer the connection is
  dropped by default (the limit is set in the Session tab; 0 keeps the connection). With the option off, every Send is a fresh connection (sign-on, request, close).
- **Sign-on**: the 0800 fields sent before the request (default DE 7, 11, 70 = 001).
- **Field names and rules** (Help menu): edit the names and layouts the app uses, all at once, in a bulk text editor (like Postman's bulk edit).
  Three tabs: data elements (`11 : System Trace Audit Number : n 6`), message types (`0800 : Network management request`) and response codes
  (`00 : Approved`). Pick the column separator (colon, pipe, semicolon, comma or tab). Layouts read `n 6` (fixed) or `ans ..999 LLL` /
  `n ..19 LL` (variable). Lines starting with `#` are ignored, and removing a line restores the built-in value. Rules apply to every
  request; a request's own Field spec still wins. They are saved with the app and included in File > Export.
- **Field spec**: override the layout of a data element when the host deviates from the standard. Example: DE 43 fixed at 10 characters, DE 62 as `n ..15 LLL`.
- **Response / Timeline**: parsed response with the response code explained, the raw sent/received text, timing, and what went wrong
  when there is no answer (timeout, partial bytes, wrong header mode).
- **Decode** (Ctrl+L): paste text or hex, pick the header mode (or let it detect), and optionally open the result as a new request.
- Export / Import of all requests as JSON from the File menu.

### Variables in values

| Variable | Value |
| -------- | ----- |
| `{{stan}}` | System trace number, 6 digits, counts up on every message sent |
| `{{gmt}}` | GMT date and time `MMDDhhmmss` (DE 7) |
| `{{time}}` / `{{date}}` | Local `hhmmss` / `MMDD` (DE 12, 13, 15) |
| `{{year}}` | Local year, 4 digits |
| `{{rrn}}` | Day of year + `hhmm` + last 5 digits of the STAN (12 characters) |

### Shortcuts

`Ctrl+Enter` send · `Ctrl+N` new request · `Ctrl+D` duplicate · `Ctrl+L` decode · `Esc` close dialog or menu.

## Notes

- Requests are stored in the webview's local storage (nothing is written outside it).
- Fixed-length numeric fields are padded with `0` on the left, other fixed fields with spaces on the right. Turn *auto-pad* off to
  have a wrong length reported as an error instead.
- Only one held connection exists at a time; sending to another host or turning *keep open* off closes it.
- Not covered: EBCDIC, MAC calculation, binary bitmaps.
