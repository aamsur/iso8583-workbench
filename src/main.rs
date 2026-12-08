// Release builds on Windows should not open a console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod iso;
mod net;

use chrono::{DateTime, Local, Utc};
use iso::{Encoded, HeaderMode, Part, SpecOverride};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::net::TcpStream;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::State;

struct AppState {
    /// Next value for {{stan}}; shared by every request so numbers never repeat in a session.
    stan: Arc<AtomicU32>,
    /// The connection kept open between sends ("hold" mode). At most one exists at a time.
    session: Arc<Mutex<Option<Session>>>,
}

/// A TCP connection that stays open after a send, together with what the host knows about it.
struct Session {
    stream: TcpStream,
    host: String,
    port: u16,
    mode: HeaderMode,
    signed_on: bool,
    /// Consecutive requests that got no answer; the host spec says to drop the connection after 3.
    no_response: u32,
    since: Instant,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize, Clone)]
struct FieldIn {
    de: u8,
    value: String,
    #[serde(default = "yes")]
    enabled: bool,
}

#[derive(Serialize, Clone)]
struct FieldOut {
    de: u8,
    name: String,
    value: String,
}

#[derive(Deserialize, Clone)]
struct BuildIn {
    mti: String,
    fields: Vec<FieldIn>,
    #[serde(default)]
    overrides: Vec<SpecOverride>,
    #[serde(default = "yes")]
    auto_pad: bool,
    header_mode: HeaderMode,
}

#[derive(Serialize, Default)]
struct WireView {
    frame_hex: String,
    frame_ascii: String,
    /// Bytes of length header in front of the body; part offsets are relative to the body.
    header_len: usize,
    mti: String,
    parts: Vec<Part>,
    fields: Vec<FieldOut>,
    rc: Option<String>,
    rc_text: Option<String>,
    error: Option<String>,
}

// ---------------------------------------------------------------------------------------------
// Variables: {{stan}} {{gmt}} {{time}} {{date}} {{year}} {{rrn}}
// ---------------------------------------------------------------------------------------------

struct Clock {
    utc: DateTime<Utc>,
    local: DateTime<Local>,
}

impl Clock {
    fn now() -> Self {
        Clock { utc: Utc::now(), local: Local::now() }
    }
}

fn resolve_vars(text: &str, stan: u32, clk: &Clock) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        match after.find("}}") {
            Some(end) => {
                let name = after[..end].trim().to_ascii_lowercase();
                let stan6 = format!("{stan:06}");
                let value = match name.as_str() {
                    "stan" => Some(stan6.clone()),
                    "gmt" | "utc" => Some(clk.utc.format("%m%d%H%M%S").to_string()),
                    "time" => Some(clk.local.format("%H%M%S").to_string()),
                    "date" => Some(clk.local.format("%m%d").to_string()),
                    "year" => Some(clk.local.format("%Y").to_string()),
                    "rrn" => Some(format!("{}{}", clk.local.format("%j%H%M"), &stan6[1..])),
                    _ => None,
                };
                match value {
                    Some(v) => out.push_str(&v),
                    None => {
                        out.push_str("{{");
                        out.push_str(&after[..end]);
                        out.push_str("}}");
                    }
                }
                rest = &after[end + 2..];
            }
            None => {
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn next_stan(counter: &AtomicU32) -> u32 {
    // Returns the current value and advances the counter (wrapping 999_999 -> 1).
    // Hand-rolled CAS loop: `fetch_update` is deprecated on new toolchains, and its
    // replacement `try_update` is newer than our MSRV (1.85).
    let mut current = counter.load(Ordering::SeqCst);
    loop {
        let next = if current >= 999_999 { 1 } else { current + 1 };
        match counter.compare_exchange_weak(current, next, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(prev) => return prev,
            Err(actual) => current = actual,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Building and viewing
// ---------------------------------------------------------------------------------------------

fn ascii_view(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| if (0x20..0x7f).contains(&b) { b as char } else { '\u{b7}' }).collect()
}

fn effective_mode(m: HeaderMode) -> HeaderMode {
    if m == HeaderMode::Auto {
        HeaderMode::None
    } else {
        m
    }
}

fn to_field_out(fields: &[(u8, String)]) -> Vec<FieldOut> {
    fields.iter().map(|(de, v)| FieldOut { de: *de, name: iso::de_name(*de).to_string(), value: v.clone() }).collect()
}

fn find_rc(fields: &[(u8, String)]) -> (Option<String>, Option<String>) {
    match fields.iter().find(|f| f.0 == 39) {
        Some((_, v)) => (Some(v.clone()), Some(iso::rc_text(v.trim()).unwrap_or("Unknown").to_string())),
        None => (None, None),
    }
}

/// Resolve variables, then encode. Returns the encoded body and the resolved field values.
fn build(b: &BuildIn, stan: u32, clk: &Clock) -> Result<(Encoded, Vec<(u8, String)>), String> {
    let resolved: Vec<(u8, String)> =
        b.fields.iter().filter(|f| f.enabled).map(|f| (f.de, resolve_vars(&f.value, stan, clk))).collect();
    let mti = resolve_vars(b.mti.trim(), stan, clk);
    let enc = iso::encode(&mti, &resolved, &b.overrides, b.auto_pad)?;
    Ok((enc, resolved))
}

fn sent_view(enc: Encoded, resolved: &[(u8, String)], frame: Vec<u8>, header_len: usize) -> WireView {
    let mti = enc.parts.first().map(|p| p.value.clone()).unwrap_or_default();
    WireView {
        frame_hex: iso::to_hex(&frame),
        frame_ascii: ascii_view(&frame),
        header_len,
        mti,
        parts: enc.parts,
        fields: to_field_out(resolved),
        rc: None,
        rc_text: None,
        error: None,
    }
}

fn received_view(raw: &[u8], header_len: usize, overrides: &[SpecOverride]) -> WireView {
    let body = &raw[header_len.min(raw.len())..];
    let d = iso::decode(body, overrides);
    let (rc, rc_text) = find_rc(&d.fields);
    WireView {
        frame_hex: iso::to_hex(raw),
        frame_ascii: ascii_view(raw),
        header_len,
        mti: d.mti,
        parts: d.parts,
        fields: to_field_out(&d.fields),
        rc,
        rc_text,
        error: d.error,
    }
}

#[derive(Serialize)]
struct PreviewOut {
    ok: bool,
    error: Option<String>,
    view: Option<WireView>,
    stan: u32,
}

#[tauri::command]
fn preview(state: State<'_, AppState>, req: BuildIn) -> PreviewOut {
    let stan = state.stan.load(Ordering::SeqCst).max(1);
    let clk = Clock::now();
    let mode = effective_mode(req.header_mode);
    match build(&req, stan, &clk) {
        Err(e) => PreviewOut { ok: false, error: Some(e), view: None, stan },
        Ok((enc, resolved)) => {
            let header = match iso::make_header(mode, enc.body.len()) {
                Ok(h) => h,
                Err(e) => return PreviewOut { ok: false, error: Some(e), view: None, stan },
            };
            let header_len = header.len();
            let mut frame = header;
            frame.extend_from_slice(&enc.body);
            PreviewOut { ok: true, error: None, view: Some(sent_view(enc, &resolved, frame, header_len)), stan }
        }
    }
}

#[derive(Deserialize)]
struct DecodeIn {
    input: String,
    /// "ascii" (the text as sent) or "hex"
    input_kind: String,
    header_mode: HeaderMode,
    #[serde(default)]
    overrides: Vec<SpecOverride>,
}

#[tauri::command]
fn decode_message(req: DecodeIn) -> Result<WireView, String> {
    let bytes = if req.input_kind == "hex" {
        iso::from_hex(&req.input)?
    } else {
        // Keep the text exactly as pasted except for line breaks added by copy/paste.
        req.input.replace(['\r', '\n'], "").into_bytes()
    };
    if bytes.is_empty() {
        return Err("nothing to decode".into());
    }
    let (header_len, _) = iso::detect_header(&bytes, req.header_mode);
    Ok(received_view(&bytes, header_len, &req.overrides))
}

#[derive(Serialize)]
struct SpecRow {
    de: u8,
    name: String,
    kind: String,
    max_len: usize,
    prefix: u8,
    text: String,
}

#[tauri::command]
fn spec_table() -> Vec<SpecRow> {
    (2u8..=128)
        .filter_map(|de| {
            iso::default_spec(de).map(|s| SpecRow {
                de,
                name: iso::de_name(de).to_string(),
                kind: format!("{:?}", s.kind).to_lowercase(),
                max_len: s.max_len,
                prefix: s.prefix,
                text: iso::spec_text(&s),
            })
        })
        .collect()
}

#[derive(Serialize)]
struct RcRow {
    code: &'static str,
    text: &'static str,
}

#[tauri::command]
fn response_codes() -> Vec<RcRow> {
    iso::RESPONSE_CODES.iter().map(|(code, text)| RcRow { code, text }).collect()
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------

fn default_signon_mti() -> String {
    "0800".into()
}

#[derive(Deserialize)]
struct SendIn {
    host: String,
    port: u16,
    header_mode: HeaderMode,
    connect_timeout_ms: u64,
    timeout_ms: u64,
    sign_on: bool,
    #[serde(default)]
    sign_on_fields: Vec<FieldIn>,
    /// MTI of the sign-on message (network management request, normally 0800).
    #[serde(default = "default_signon_mti")]
    sign_on_mti: String,
    mti: String,
    fields: Vec<FieldIn>,
    #[serde(default)]
    overrides: Vec<SpecOverride>,
    #[serde(default = "yes")]
    auto_pad: bool,
    /// Keep the connection open afterwards and reuse it (sign-on is then sent only once).
    #[serde(default)]
    hold: bool,
    /// Only connect (and sign on if asked); do not send the request.
    #[serde(default)]
    connect_only: bool,
    /// Drop a held connection after this many requests in a row without an answer (0 = never).
    #[serde(default = "default_max_no_response")]
    max_no_response: u32,
}

fn default_max_no_response() -> u32 {
    3
}

#[derive(Serialize, Default)]
struct StepOut {
    label: String,
    sent: Option<WireView>,
    received: Option<WireView>,
    error: Option<String>,
    elapsed_ms: u128,
}

#[derive(Serialize, Default)]
struct SendOut {
    steps: Vec<StepOut>,
    connect_ms: Option<u128>,
    error: Option<String>,
    ok: bool,
    /// The held connection from an earlier send was reused.
    reused: bool,
    /// The connection is still open after this send.
    held: bool,
    /// Bytes that were already waiting on the connection before a send (late answers).
    stale: Vec<WireView>,
}

fn session_alive(s: &mut Session) -> bool {
    if s.stream.set_nonblocking(true).is_err() {
        return false;
    }
    let mut b = [0u8; 1];
    let alive = match s.stream.peek(&mut b) {
        Ok(0) => false,
        Ok(_) => true,
        Err(e) => e.kind() == std::io::ErrorKind::WouldBlock,
    };
    let _ = s.stream.set_nonblocking(false);
    alive
}

/// Anything that arrived without being asked for (a late answer to an earlier request).
fn drain_pending(stream: &mut TcpStream) -> Vec<u8> {
    let mut out = Vec::new();
    if stream.set_nonblocking(true).is_err() {
        return out;
    }
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => out.extend_from_slice(&buf[..n]),
        }
    }
    let _ = stream.set_nonblocking(false);
    out
}

fn do_send(req: SendIn, counter: &AtomicU32, slot: &Mutex<Option<Session>>) -> SendOut {
    let mut out = SendOut::default();
    let mode = effective_mode(req.header_mode);
    let host = req.host.trim().to_string();
    let t0 = Instant::now();

    // Take the held connection out of the slot. It goes back only if it is still usable.
    let held = slot.lock().unwrap().take();
    let mut reuse: Option<Session> = None;
    if let Some(mut s) = held {
        if req.hold && s.host == host && s.port == req.port && s.mode == mode && session_alive(&mut s) {
            reuse = Some(s);
        }
    }
    let mut session = match reuse {
        Some(s) => {
            out.reused = true;
            s
        }
        None => match net::connect(&host, req.port, Duration::from_millis(req.connect_timeout_ms.max(100))) {
            Ok(stream) => Session { stream, host: host.clone(), port: req.port, mode, signed_on: false, no_response: 0, since: Instant::now() },
            Err(e) => {
                out.error = Some(e);
                return out;
            }
        },
    };
    out.connect_ms = Some(t0.elapsed().as_millis());

    let keep = run_steps(&req, &mut session, counter, mode, &mut out);
    out.held = req.hold && keep;
    if out.held {
        *slot.lock().unwrap() = Some(session);
    }
    out
}

/// Sends the sign-on (when needed) and the request. Returns whether the connection is still usable.
fn run_steps(req: &SendIn, session: &mut Session, counter: &AtomicU32, mode: HeaderMode, out: &mut SendOut) -> bool {
    let mut plans: Vec<(String, BuildIn)> = Vec::new();
    if req.sign_on && !session.signed_on {
        plans.push((
            "Sign-on".into(),
            BuildIn { mti: req.sign_on_mti.clone(), fields: req.sign_on_fields.clone(), overrides: req.overrides.clone(), auto_pad: req.auto_pad, header_mode: mode },
        ));
    }
    if !req.connect_only {
        plans.push((
            "Request".into(),
            BuildIn { mti: req.mti.clone(), fields: req.fields.clone(), overrides: req.overrides.clone(), auto_pad: req.auto_pad, header_mode: mode },
        ));
    }

    for (label, plan) in plans {
        let mut step = StepOut { label: label.clone(), ..Default::default() };

        let stale = drain_pending(&mut session.stream);
        if !stale.is_empty() {
            let hl = iso::detect_header(&stale, mode).0;
            out.stale.push(received_view(&stale, hl, &req.overrides));
        }

        let stan = next_stan(counter);
        let clk = Clock::now();
        let (enc, resolved) = match build(&plan, stan, &clk) {
            Ok(v) => v,
            Err(e) => {
                step.error = Some(format!("{label}: {e}"));
                out.error = step.error.clone();
                out.steps.push(step);
                return true;
            }
        };
        let body = enc.body.clone();
        let started = Instant::now();
        let frame = match net::send_frame(&mut session.stream, mode, &body) {
            Ok(f) => f,
            Err(e) => {
                step.error = Some(e);
                out.error = step.error.clone();
                out.steps.push(step);
                return false;
            }
        };
        let header_len = frame.len() - body.len();
        step.sent = Some(sent_view(enc, &resolved, frame, header_len));

        match net::read_frame(&mut session.stream, mode, Duration::from_millis(req.timeout_ms.max(100))) {
            Ok(rx) => {
                step.elapsed_ms = started.elapsed().as_millis();
                session.no_response = 0;
                let view = received_view(&rx.raw, rx.header_len, &req.overrides);
                if label == "Sign-on" {
                    session.signed_on = view.rc.as_deref().map(str::trim) == Some("00");
                }
                step.received = Some(view);
            }
            Err((msg, partial)) => {
                step.elapsed_ms = started.elapsed().as_millis();
                if !partial.is_empty() {
                    let hl = iso::detect_header(&partial, mode).0;
                    step.received = Some(received_view(&partial, hl, &req.overrides));
                }
                step.error = Some(msg.clone());
                out.error = Some(format!("{label}: {msg}"));
                out.steps.push(step);
                if msg.contains("closed") {
                    return false;
                }
                session.no_response += 1;
                if label == "Sign-on" {
                    session.signed_on = false;
                }
                // Optional rule: after N unanswered messages the old connection is dropped (0 = keep it).
                return req.max_no_response == 0 || session.no_response < req.max_no_response;
            }
        }
        out.steps.push(step);
    }
    out.ok = true;
    true
}

#[tauri::command]
async fn send(state: State<'_, AppState>, req: SendIn) -> Result<SendOut, String> {
    let counter = state.stan.clone();
    let slot = state.session.clone();
    tauri::async_runtime::spawn_blocking(move || do_send(req, &counter, &slot)).await.map_err(|e| e.to_string())
}

#[derive(Serialize, Default)]
struct SessionInfo {
    connected: bool,
    host: String,
    port: u16,
    signed_on: bool,
    no_response: u32,
    age_s: u64,
}

#[tauri::command]
fn session_info(state: State<'_, AppState>) -> SessionInfo {
    let mut guard = state.session.lock().unwrap();
    let alive = match guard.as_mut() {
        Some(s) => session_alive(s),
        None => false,
    };
    if !alive {
        *guard = None;
        return SessionInfo::default();
    }
    match guard.as_ref() {
        Some(s) => SessionInfo { connected: true, host: s.host.clone(), port: s.port, signed_on: s.signed_on, no_response: s.no_response, age_s: s.since.elapsed().as_secs() },
        None => SessionInfo::default(),
    }
}

#[tauri::command]
fn disconnect(state: State<'_, AppState>) -> bool {
    state.session.lock().unwrap().take().is_some()
}

#[derive(Serialize)]
struct TestOut {
    ok: bool,
    ms: u128,
    error: Option<String>,
}

#[tauri::command]
async fn test_connection(host: String, port: u16, timeout_ms: u64) -> Result<TestOut, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let t = Instant::now();
        match net::connect(&host, port, Duration::from_millis(timeout_ms.max(100))) {
            Ok(_) => TestOut { ok: true, ms: t.elapsed().as_millis(), error: None },
            Err(e) => TestOut { ok: false, ms: t.elapsed().as_millis(), error: Some(e) },
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Version shown in Help > About. Release builds set ISO8583_WORKBENCH_VERSION from the git tag.
#[tauri::command]
fn app_version() -> String {
    option_env!("ISO8583_WORKBENCH_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")).to_string()
}

#[tauri::command]
fn get_stan(state: State<'_, AppState>) -> u32 {
    state.stan.load(Ordering::SeqCst)
}

#[tauri::command]
fn set_stan(state: State<'_, AppState>, value: u32) -> u32 {
    let v = value.clamp(1, 999_999);
    state.stan.store(v, Ordering::SeqCst);
    v
}

fn main() {
    tauri::Builder::default()
        .manage(AppState { stan: Arc::new(AtomicU32::new(1)), session: Arc::new(Mutex::new(None)) })
        .invoke_handler(tauri::generate_handler![
            preview,
            decode_message,
            spec_table,
            response_codes,
            send,
            test_connection,
            get_stan,
            app_version,
            set_stan,
            session_info,
            disconnect
        ])
        .run(tauri::generate_context!())
        .expect("error while running ISO8583 Workbench");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;

    /// A stand-in for the host: answers every 0800 with 0810 and every other message with 0210, RC 00.
    fn fake_host(listener: TcpListener, conns: Arc<AtomicUsize>, signons: Arc<AtomicUsize>, requests: Arc<AtomicUsize>) {
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = match stream {
                    Ok(s) => s,
                    Err(_) => break,
                };
                conns.fetch_add(1, Ordering::SeqCst);
                let (signons, requests) = (signons.clone(), requests.clone());
                std::thread::spawn(move || loop {
                    let mut hdr = [0u8; 4];
                    if stream.read_exact(&mut hdr).is_err() {
                        break;
                    }
                    let n: usize = String::from_utf8_lossy(&hdr).parse().unwrap();
                    let mut body = vec![0u8; n];
                    if stream.read_exact(&mut body).is_err() {
                        break;
                    }
                    let d = iso::decode(&body, &[]);
                    let reply_mti = if d.mti == "0800" {
                        signons.fetch_add(1, Ordering::SeqCst);
                        "0810"
                    } else {
                        requests.fetch_add(1, Ordering::SeqCst);
                        "0210"
                    };
                    let stan = d.fields.iter().find(|f| f.0 == 11).map(|f| f.1.clone()).unwrap_or_else(|| "000000".into());
                    let reply = iso::encode(reply_mti, &[(11, stan), (39, "00".into())], &[], true).unwrap();
                    let mut frame = format!("{:04}", reply.body.len()).into_bytes();
                    frame.extend_from_slice(&reply.body);
                    if stream.write_all(&frame).is_err() {
                        break;
                    }
                });
            }
        });
    }

    fn field(de: u8, value: &str) -> FieldIn {
        FieldIn { de, value: value.into(), enabled: true }
    }

    fn request(port: u16, hold: bool, sign_on: bool, timeout_ms: u64) -> SendIn {
        SendIn {
            host: "127.0.0.1".into(),
            port,
            header_mode: HeaderMode::Ascii4,
            connect_timeout_ms: 1000,
            timeout_ms,
            sign_on,
            sign_on_fields: vec![field(7, "{{gmt}}"), field(11, "{{stan}}"), field(70, "001")],
            sign_on_mti: "0800".into(),
            mti: "0200".into(),
            fields: vec![field(3, "350011"), field(11, "{{stan}}")],
            overrides: vec![],
            auto_pad: true,
            hold,
            connect_only: false,
            max_no_response: 3,
        }
    }

    #[test]
    fn held_connection_signs_on_once_and_is_reused() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (conns, signons, requests) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        fake_host(listener, conns.clone(), signons.clone(), requests.clone());
        let counter = AtomicU32::new(1);
        let slot: Mutex<Option<Session>> = Mutex::new(None);

        let r1 = do_send(request(port, true, true, 2000), &counter, &slot);
        assert!(r1.ok, "{:?}", r1.error);
        assert!(!r1.reused && r1.held);
        assert_eq!(r1.steps.iter().map(|s| s.label.as_str()).collect::<Vec<_>>(), ["Sign-on", "Request"]);
        assert_eq!(r1.steps[1].received.as_ref().unwrap().rc.as_deref(), Some("00"));

        let r2 = do_send(request(port, true, true, 2000), &counter, &slot);
        assert!(r2.ok, "{:?}", r2.error);
        assert!(r2.reused && r2.held);
        assert_eq!(r2.steps.len(), 1, "sign-on must not be repeated on a held connection");
        assert_eq!(r2.steps[0].label, "Request");

        assert_eq!(signons.load(Ordering::SeqCst), 1);
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        assert_eq!(conns.load(Ordering::SeqCst), 1);
        // STANs keep counting across messages: sign-on 1, request 2, request 3
        assert_eq!(counter.load(Ordering::SeqCst), 4);

        // Without hold the old connection is closed and a fresh one signs on again.
        let r3 = do_send(request(port, false, true, 2000), &counter, &slot);
        assert!(r3.ok && !r3.reused && !r3.held);
        assert_eq!(r3.steps.len(), 2);
        assert_eq!(conns.load(Ordering::SeqCst), 2);
        assert_eq!(signons.load(Ordering::SeqCst), 2);
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn connection_is_dropped_after_three_unanswered_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let mut keep = Vec::new();
            for s in listener.incoming().flatten() {
                keep.push(s); // accept and stay silent
            }
        });
        let counter = AtomicU32::new(1);
        let slot: Mutex<Option<Session>> = Mutex::new(None);
        for expected_held in [true, true, false] {
            let r = do_send(request(port, true, false, 150), &counter, &slot);
            assert!(!r.ok);
            assert!(r.error.as_deref().unwrap_or("").contains("no response"), "{:?}", r.error);
            assert_eq!(r.held, expected_held);
        }
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn late_answer_is_reported_not_swallowed() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let mut buf = [0u8; 512];
                    let mut first = true;
                    while let Ok(n) = s.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        if first {
                            // answer the first request only after the client has given up on it
                            first = false;
                            std::thread::sleep(Duration::from_millis(400));
                            let late = iso::encode("0210", &[(11, "000001".into()), (39, "00".into())], &[], true).unwrap();
                            let mut frame = format!("{:04}", late.body.len()).into_bytes();
                            frame.extend_from_slice(&late.body);
                            let _ = s.write_all(&frame);
                        }
                    }
                });
            }
        });
        let counter = AtomicU32::new(1);
        let slot: Mutex<Option<Session>> = Mutex::new(None);
        let r1 = do_send(request(port, true, false, 100), &counter, &slot);
        assert!(!r1.ok && r1.held);
        std::thread::sleep(Duration::from_millis(600));
        let r2 = do_send(request(port, true, false, 100), &counter, &slot);
        assert_eq!(r2.stale.len(), 1, "the late 0210 must be surfaced");
        assert_eq!(r2.stale[0].mti, "0210");
    }
}
