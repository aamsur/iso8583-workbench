//! Blocking TCP helpers: connect, send one framed message, read one framed response.

use crate::iso::{make_header, HeaderMode};
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

pub fn connect(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addrs: Vec<_> = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("cannot resolve {host}:{port}: {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("{host}:{port} did not resolve to any address"));
    }
    let mut last = String::new();
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => {
                let _ = s.set_nodelay(true);
                return Ok(s);
            }
            Err(e) => last = format!("{addr}: {e}"),
        }
    }
    Err(format!("cannot connect to {host}:{port} ({last})"))
}

/// Frame = header + body. Returns the exact bytes written.
pub fn send_frame(stream: &mut TcpStream, mode: HeaderMode, body: &[u8]) -> Result<Vec<u8>, String> {
    let mut frame = make_header(mode, body.len())?;
    frame.extend_from_slice(body);
    stream.write_all(&frame).map_err(|e| format!("send failed: {e}"))?;
    stream.flush().map_err(|e| format!("send failed: {e}"))?;
    Ok(frame)
}

pub struct Received {
    /// Everything read from the socket, header included.
    pub raw: Vec<u8>,
    /// Number of leading bytes in `raw` that are the length header.
    pub header_len: usize,
}

fn is_timeout(e: &std::io::Error) -> bool {
    matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut)
}

/// Reads one response. With a length header the exact message is read; with `None` whatever
/// arrives within the timeout is collected until the line goes quiet for 300 ms.
pub fn read_frame(stream: &mut TcpStream, mode: HeaderMode, timeout: Duration) -> Result<Received, (String, Vec<u8>)> {
    let _ = stream.set_read_timeout(Some(timeout));
    let ms = timeout.as_millis();
    match mode {
        HeaderMode::Ascii4 | HeaderMode::Binary2 => {
            let hlen = if mode == HeaderMode::Ascii4 { 4 } else { 2 };
            let mut raw = vec![0u8; hlen];
            read_exact_partial(stream, &mut raw).map_err(|(e, got)| {
                let msg = if is_timeout(&e) {
                    format!("no response within {ms} ms")
                } else {
                    format!("reading the length header failed: {e}")
                };
                (msg, raw[..got].to_vec())
            })?;
            let n = if mode == HeaderMode::Ascii4 {
                let text = String::from_utf8_lossy(&raw).to_string();
                text.trim().parse::<usize>().map_err(|_| (format!("response header '{text}' is not a 4-digit length; is the header mode right?"), raw.clone()))?
            } else {
                u16::from_be_bytes([raw[0], raw[1]]) as usize
            };
            if n > 1_000_000 {
                return Err((format!("response header announces {n} bytes; header mode is probably wrong"), raw));
            }
            let mut body = vec![0u8; n];
            if let Err((e, got)) = read_exact_partial(stream, &mut body) {
                raw.extend_from_slice(&body[..got]);
                let msg = if is_timeout(&e) {
                    format!("response header announced {n} bytes but only {got} arrived within {ms} ms")
                } else {
                    format!("connection closed after {got} of {n} bytes: {e}")
                };
                return Err((msg, raw));
            }
            raw.extend_from_slice(&body);
            Ok(Received { raw, header_len: hlen })
        }
        _ => {
            let mut raw: Vec<u8> = Vec::new();
            let mut buf = [0u8; 4096];
            match stream.read(&mut buf) {
                Ok(0) => return Err(("connection closed by the peer without a response".into(), raw)),
                Ok(n) => raw.extend_from_slice(&buf[..n]),
                Err(e) if is_timeout(&e) => return Err((format!("no response within {ms} ms"), raw)),
                Err(e) => return Err((format!("receive failed: {e}"), raw)),
            }
            let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => raw.extend_from_slice(&buf[..n]),
                    Err(_) => break,
                }
            }
            Ok(Received { raw, header_len: 0 })
        }
    }
}

/// Like read_exact, but reports how many bytes were read before the error.
fn read_exact_partial(stream: &mut TcpStream, buf: &mut [u8]) -> Result<(), (std::io::Error, usize)> {
    let mut got = 0;
    while got < buf.len() {
        match stream.read(&mut buf[got..]) {
            Ok(0) => return Err((std::io::Error::new(ErrorKind::UnexpectedEof, "connection closed by the peer"), got)),
            Ok(n) => got += n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err((e, got)),
        }
    }
    Ok(())
}
