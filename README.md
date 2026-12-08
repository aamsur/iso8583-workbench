# ISO8583 Workbench

Desktop app to compose, send and decode ISO 8583 (1987) messages over TCP, for developers and testers who work against a bank or
switch interface. Rust + Tauri 2, plain JavaScript UI (no bundler).

![ISO8583 Workbench: composing an echo test (0800 / 301), with the exact bytes and the field breakdown](docs/screenshot.png)

Wire format: ASCII. MTI as 4 digits, bitmaps as hex text (16 characters, 32 with a secondary bitmap), length prefixes as decimal
digits, plus an optional message length header. The unit tests compare messages byte for byte against a reference codec.

## Install

Download the installer for your system from the [Releases](../../releases) page.

| System | File | How to install |
| ------ | ---- | -------------- |
| Ubuntu, Debian | `iso8583-workbench_<version>_amd64.deb` | `sudo apt install ./iso8583-workbench_<version>_amd64.deb` |
| Fedora, openSUSE and other RPM distributions | `iso8583-workbench-<version>-1.x86_64.rpm` | `sudo dnf install ./iso8583-workbench-<version>-1.x86_64.rpm` |
| Any other Linux | `iso8583-workbench_<version>_amd64.AppImage` | `chmod +x` the file, then run it |
| Windows 10 and 11 | `iso8583-workbench_<version>_windows-x64-setup.exe` | Run the installer |
| Windows, no internet during install | `iso8583-workbench_<version>_windows-x64-setup-full.exe` | Run the installer. About 130 MB larger: it includes the WebView2 runtime |
| macOS (Intel and Apple Silicon) | `iso8583-workbench_<version>_macos-universal.dmg` | Open it and drag the app to Applications |

The regular Windows installer downloads the WebView2 runtime (the engine that draws the app) if the PC does not have it yet;
Windows 11 and up-to-date Windows 10 already do. Use the `-full.exe` installer on PCs without internet access.

Linux packages are built on Ubuntu 22.04 and need a distribution of that age or newer (glibc 2.35, WebKitGTK 4.1).

The Windows and macOS builds are not signed with a paid certificate, so the system warns the first time:

- **Windows:** SmartScreen shows "Windows protected your PC". Choose **More info**, then **Run anyway**.
- **macOS:** the app "cannot be opened because the developer cannot be verified". Right-click the app in Applications, choose
  **Open**, then **Open** again. If macOS says the app is damaged, run `xattr -dr com.apple.quarantine "/Applications/ISO8583 Workbench.app"`.

Installing a newer version over an older one keeps your saved requests and rules.

## Features

### Requests

- **Request list** with a filter by name, host or MTI. Each row shows the MTI, host and port, the number of fields, and a coloured
  dot for the result of the last Send.
- **New, Duplicate and Delete** from the toolbar, the File menu or shortcuts. Delete asks for confirmation.
- **Starter requests** on first launch: a financial request (0200), a sign-on (0800 / 001) and an echo test (0800 / 301).
- **Saved automatically** between launches.
- **Export and import as JSON** (File menu), to back up requests or share them. Exports include your field names and rules.
- **Import an ISO message as a request** (File > Import ISO message…, `Ctrl+I`). Paste a raw message, as text or hex, with or
  without a length header, and it becomes a new request.
  - The field layout of the selected request is used, including its Field spec overrides.
  - By default, one-off values are replaced with variables so each send gets fresh values: DE 7 → `{{gmt}}`, DE 11 → `{{stan}}`,
    DE 12 → `{{time}}`, DE 13 and DE 15 → `{{date}}`, DE 37 → `{{rrn}}`. Untick the option to replay the message exactly as pasted.
  - **Preview** shows the decoded fields before you import.

### Composing messages

- **Fields tab.** Set the MTI and list data elements by number. Each row shows the field name, its layout (for example `n 6` or
  `ans ..999 LLL`) and the number of bytes it takes on the wire. A field can be ticked off without deleting it.
- **Add a common field** from a list, or type any DE from 2 to 128. The secondary bitmap is added when a field above 64 is used.
- **Generated for you:** the bitmap, the LL and LLL length prefixes, and padding of fixed-length fields (numeric fields with `0` on
  the left, other fields with spaces on the right). Turn **auto-pad** off to have a wrong length reported as an error instead.
- **Live validation.** A value that does not fit its field (wrong length, not numeric, too long) is reported immediately and the
  row is highlighted.
- **Exact bytes always visible.** The bar under the title shows the message that Send would transmit, as text or hex, with its size
  and a copy button. The toolbar can also copy the message as text or as hex.
- **Variables in values**, filled in at send time (see the table below).
- **Next STAN** can be viewed and set by hand in the Connection tab, and is shown in the status bar.

### Matching the host

- **Field spec tab.** Override the type, maximum length and length prefix of any data element for one request, when the host
  deviates from ISO 8583:1987. For example, DE 43 fixed at 10 characters or DE 62 as `n ..15 LLL`. Empty cells keep the default.
- **Field names and rules** (Help menu). A bulk text editor, like Postman's bulk edit, for the names and layouts the app uses for
  every request, with three tabs:
  - data elements: `11 : System Trace Audit Number : n 6`
  - message types: `0800 : Network management request`
  - response codes: `00 : Approved`

  Layouts read `n 6` (fixed) or `ans ..999 LLL` / `n ..19 LL` (variable). Pick the column separator (colon, pipe, semicolon, comma
  or tab). Lines starting with `#` are ignored, and removing a line restores the built-in value. A request's own Field spec still
  takes priority over these rules.

### Connecting and sending

- **Connection tab:** host, port, connect timeout, response timeout, and **Test connection** to check that the port is reachable.
- **Length header:** 4-digit ASCII, 2-byte binary or none.
- **Session tab** with three modes:
  - **No sign-on:** each Send opens a connection, sends the request and closes it.
  - **Sign on at every Send:** an 0800 sign-on is sent first on the same connection.
  - **Keep one connection open:** the first Send connects and signs on; later Sends reuse the connection and skip the sign-on, so
    the host sees one session. **Connect now** and **Disconnect** open and close it by hand, and the status bar shows when a
    connection is held. Only one connection is held at a time: sending to another host or turning this mode off closes it.
- **Editable sign-on message** (MTI and fields; by default DE 7, 11 and 70 = 001) with a preview of its bytes. The sign-on fields
  are greyed out when the mode does not send them.
- **No-response limit.** A held connection is dropped after a set number of unanswered requests in a row. The default is 3; 0 keeps
  the connection.
- **Late replies are kept.** Data that arrives on a held connection before a Send (for example a late answer to an earlier message)
  is shown in the Timeline instead of being thrown away.

### Reading the result

- **Message panel** under the editor, with three tabs:
  - **Message:** what Send would transmit now, field by field.
  - **Response:** the reply split into fields, with the response code (DE 39) and its meaning, and the round-trip time.
  - **Timeline:** every step (sign-on and request) with the raw `SENT` and `RECV` text and timings.
- **Fields or Hex view.** The hex view is a colour-coded dump with a legend, so each byte can be traced to its field.
- **Clear errors when there is no answer:** could not connect, timeout, connection closed by the host, partial data, or a likely
  wrong length header.
- **Status bar and request header** summarise the last result, for example `Response from 127.0.0.1:8583 in 120 ms · RC 00`.

### Decoding

- **Decode a message** (`Ctrl+L`). Paste text or hex, choose the length header or let the app detect it, and see every field with
  its name, length prefix, size in bytes and value. Uses the selected request's field layout, optionally with its overrides.
- **Open as request** turns the decoded message into a new request.

### App

- **Light, dark or system theme** (View menu).
- **Resizable panels.** The sizes of the request list and the message panel are remembered, and the message panel can be hidden.
- **Help menu** with a quick start, a reference of fields, variables, shortcuts and response codes, and About with the version.

### Variables in values

| Variable | Value |
| -------- | ----- |
| `{{stan}}` | System trace number, 6 digits, counts up on every message sent |
| `{{gmt}}` | GMT date and time `MMDDhhmmss` (DE 7) |
| `{{time}}` / `{{date}}` | Local `hhmmss` / `MMDD` (DE 12, 13, 15) |
| `{{year}}` | Local year, 4 digits |
| `{{rrn}}` | Day of year + `hhmm` + last 5 digits of the STAN (12 characters) |

### Shortcuts

| Key | Action |
| --- | ------ |
| `Ctrl+Enter` | Send |
| `Ctrl+N` | New request |
| `Ctrl+D` | Duplicate the selected request |
| `Ctrl+L` | Decode a message |
| `Ctrl+I` | Import an ISO message as a request |
| `Esc` | Close a dialog or menu |

## Limitations

- ASCII only: no EBCDIC, no MAC calculation, no binary bitmaps.
- Windows and macOS builds are unsigned (see [Install](#install)). Linux builds are x86_64 only.
- The built-in response-code descriptions may differ from your host's. Change them in Help > Field names and rules.
- Requests are stored in the app's own storage (the webview's local storage); nothing is written elsewhere.

## Build from source

Needs Rust. On Linux, also the usual Tauri 2 libraries (`webkit2gtk-4.1`, GTK 3); Windows needs WebView2, which Windows 10 and 11
already include.

```sh
cargo run                # development
cargo build --release    # optimised binary
cargo test               # codec tests
```

## Releasing

Publishing a GitHub Release (tag like `v1.2.0`) runs `.github/workflows/release.yml`: it runs the tests on Linux, Windows and macOS,
builds the `.deb` with `cargo-deb` and the other installers with the Tauri bundler (`cargo tauri build`), and attaches them all to
the release. The tag becomes the package version and the version shown in
Help > About. The workflow can also be started by hand (Actions > Release > Run workflow); that only produces the installers as
workflow artifacts.

## License

MIT or Apache-2.0, at your option.
