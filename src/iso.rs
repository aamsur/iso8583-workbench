//! ISO 8583 (1987) codec, ASCII encoding: MTI as 4 digits, bitmaps as hex text,
//! length prefixes as decimal digits. Matches what `python-iso8583` `default_ascii` produces.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    N,
    A,
    An,
    Ans,
    B,
    Z,
    Xn,
}

/// `max_len` counts characters, except for `B` where it counts bytes.
/// `prefix`: 0 = fixed length, 2 = LLVAR, 3 = LLLVAR.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Spec {
    pub kind: Kind,
    pub max_len: usize,
    pub prefix: u8,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SpecOverride {
    pub de: u8,
    #[serde(default)]
    pub kind: Option<Kind>,
    #[serde(default)]
    pub max_len: Option<usize>,
    #[serde(default)]
    pub prefix: Option<u8>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Part {
    /// "MTI", "Bitmap", "DE 3" ...
    pub label: String,
    pub de: Option<u8>,
    pub name: String,
    /// Offset inside the message body (header excluded).
    pub offset: usize,
    /// Total bytes of this part, length prefix included.
    pub len: usize,
    pub prefix: String,
    pub value: String,
}

const fn s(kind: Kind, max_len: usize, prefix: u8) -> Spec {
    Spec { kind, max_len, prefix }
}

/// Standard 1987 layout. Field 1 is the secondary bitmap and is handled separately.
pub fn default_spec(de: u8) -> Option<Spec> {
    use Kind::*;
    Some(match de {
        2 => s(N, 19, 2),
        3 => s(N, 6, 0),
        4..=6 => s(N, 12, 0),
        7 => s(N, 10, 0),
        8..=10 => s(N, 8, 0),
        11 | 12 => s(N, 6, 0),
        13..=18 => s(N, 4, 0),
        19..=24 => s(N, 3, 0),
        25 | 26 => s(N, 2, 0),
        27 => s(N, 1, 0),
        28..=31 => s(Xn, 9, 0),
        32 | 33 => s(N, 11, 2),
        34 => s(Ans, 28, 2),
        35 => s(Z, 37, 2),
        36 => s(N, 104, 3),
        37 => s(An, 12, 0),
        38 => s(An, 6, 0),
        39 => s(An, 2, 0),
        40 => s(An, 3, 0),
        41 => s(Ans, 8, 0),
        42 => s(Ans, 15, 0),
        43 => s(Ans, 40, 0),
        44 => s(An, 25, 2),
        45 => s(An, 76, 2),
        46..=48 => s(Ans, 999, 3),
        49..=51 => s(An, 3, 0),
        52 => s(B, 8, 0),
        53 => s(N, 16, 0),
        54 => s(An, 120, 3),
        55..=63 => s(Ans, 999, 3),
        64 => s(B, 8, 0),
        66 => s(N, 1, 0),
        67 => s(N, 2, 0),
        68 | 69 | 70 => s(N, 3, 0),
        71..=72 => s(N, 4, 0),
        73 => s(N, 6, 0),
        74..=81 => s(N, 10, 0),
        82..=85 => s(N, 12, 0),
        86 => s(N, 16, 0),
        87..=89 => s(Xn, 16, 0),
        90 => s(N, 42, 0),
        91 => s(An, 1, 0),
        92 => s(N, 2, 0),
        93 => s(N, 5, 0),
        94 => s(An, 7, 0),
        95 => s(An, 42, 0),
        96 => s(B, 8, 0),
        97 => s(Xn, 17, 0),
        98 => s(Ans, 25, 0),
        99 | 100 => s(N, 11, 2),
        101 => s(Ans, 17, 0),
        102 | 103 => s(Ans, 28, 2),
        104 => s(Ans, 100, 3),
        105..=127 => s(Ans, 999, 3),
        128 => s(B, 8, 0),
        _ => return None,
    })
}

const NAMES: [&str; 129] = [
    "",
    "Secondary Bitmap",
    "Primary Account Number",
    "Processing Code",
    "Transaction Amount",
    "Settlement Amount",
    "Cardholder Billing Amount",
    "Transmission Date & Time",
    "Cardholder Billing Fee",
    "Settlement Conversion Rate",
    "Cardholder Billing Conv. Rate",
    "System Trace Audit Number",
    "Local Transaction Time",
    "Local Transaction Date",
    "Expiration Date",
    "Settlement Date",
    "Conversion Date",
    "Capture Date",
    "Merchant Type",
    "Acquirer Country Code",
    "PAN Extended Country Code",
    "Forwarding Inst. Country Code",
    "POS Entry Mode",
    "Card Sequence Number",
    "Network International ID",
    "POS Condition Code",
    "POS PIN Capture Code",
    "Authorization ID Resp. Length",
    "Transaction Fee Amount",
    "Settlement Fee Amount",
    "Transaction Processing Fee",
    "Settlement Processing Fee",
    "Acquiring Institution ID",
    "Forwarding Institution ID",
    "PAN Extended",
    "Track 2 Data",
    "Track 3 Data",
    "Retrieval Reference Number",
    "Authorization ID Response",
    "Response Code",
    "Service Restriction Code",
    "Terminal Identification",
    "Card Acceptor ID Code",
    "Card Acceptor Name/Location",
    "Additional Response Data",
    "Track 1 Data",
    "Additional Data (ISO)",
    "Additional Data (National)",
    "Additional Data (Private)",
    "Transaction Currency Code",
    "Settlement Currency Code",
    "Cardholder Billing Currency",
    "PIN Data",
    "Security Related Control Info",
    "Additional Amounts",
    "ICC Data",
    "Reserved (ISO)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (Private)",
    "Reserved (Private)",
    "Reserved (Private)",
    "MAC",
    "Bitmap Extended",
    "Settlement Code",
    "Extended Payment Code",
    "Receiving Inst. Country Code",
    "Settlement Inst. Country Code",
    "Network Management Info Code",
    "Message Number",
    "Message Number Last",
    "Action Date",
    "Credits Number",
    "Credits Reversal Number",
    "Debits Number",
    "Debits Reversal Number",
    "Transfer Number",
    "Transfer Reversal Number",
    "Inquiries Number",
    "Authorizations Number",
    "Credits Processing Fee",
    "Credits Transaction Fee",
    "Debits Processing Fee",
    "Debits Transaction Fee",
    "Credits Amount",
    "Credits Reversal Amount",
    "Debits Amount",
    "Debits Reversal Amount",
    "Original Data Elements",
    "File Update Code",
    "File Security Code",
    "Response Indicator",
    "Service Indicator",
    "Replacement Amounts",
    "Message Security Code",
    "Net Settlement Amount",
    "Payee",
    "Settlement Institution ID",
    "Receiving Institution ID",
    "File Name",
    "Account Identification 1",
    "Account Identification 2",
    "Transaction Description",
    "Reserved (ISO)",
    "Reserved (ISO)",
    "Reserved (ISO)",
    "Reserved (ISO)",
    "Reserved (ISO)",
    "Reserved (ISO)",
    "Reserved (ISO)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (National)",
    "Reserved (Private)",
    "Reserved (Private)",
    "Reserved (Private)",
    "Reserved (Private)",
    "Reserved (Private)",
    "Reserved (Private)",
    "Reserved (Private)",
    "Reserved (Private)",
    "MAC (Secondary)",
];

pub fn de_name(de: u8) -> &'static str {
    NAMES.get(de as usize).copied().unwrap_or("")
}

pub fn resolve_spec(de: u8, overrides: &[SpecOverride]) -> Option<Spec> {
    let mut spec = default_spec(de);
    if let Some(o) = overrides.iter().rev().find(|o| o.de == de) {
        let base = spec.unwrap_or(Spec { kind: Kind::Ans, max_len: 999, prefix: 3 });
        spec = Some(Spec {
            kind: o.kind.unwrap_or(base.kind),
            max_len: o.max_len.unwrap_or(base.max_len),
            prefix: o.prefix.unwrap_or(base.prefix),
        });
    }
    spec
}

pub fn spec_text(spec: &Spec) -> String {
    let k = format!("{:?}", spec.kind).to_lowercase();
    match spec.prefix {
        0 => format!("{k} {}", spec.max_len),
        2 => format!("{k} ..{} LL", spec.max_len),
        _ => format!("{k} ..{} LLL", spec.max_len),
    }
}

pub fn to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02X}"));
    }
    out
}

pub fn from_hex(text: &str) -> Result<Vec<u8>, String> {
    let clean: String = text.chars().filter(|c| !c.is_whitespace() && *c != ':' && *c != '-').collect();
    let clean = clean.strip_prefix("0x").unwrap_or(&clean).to_string();
    if clean.len() % 2 != 0 {
        return Err("hex text must have an even number of digits".into());
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    for i in (0..clean.len()).step_by(2) {
        let pair = &clean[i..i + 2];
        out.push(u8::from_str_radix(pair, 16).map_err(|_| format!("'{pair}' is not a hex byte"))?);
    }
    Ok(out)
}

fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

// ---------------------------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct Encoded {
    pub body: Vec<u8>,
    pub parts: Vec<Part>,
}

pub fn encode(mti: &str, fields: &[(u8, String)], overrides: &[SpecOverride], auto_pad: bool) -> Result<Encoded, String> {
    if mti.len() != 4 || !mti.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("MTI must be 4 digits, got '{mti}'"));
    }
    let mut fields: Vec<(u8, String)> = fields.to_vec();
    fields.sort_by_key(|f| f.0);
    for w in fields.windows(2) {
        if w[0].0 == w[1].0 {
            return Err(format!("DE {} appears more than once", w[0].0));
        }
    }
    for (de, _) in &fields {
        if *de == 0 || *de > 128 {
            return Err(format!("DE {de} is out of range (2-128)"));
        }
        if *de == 1 {
            return Err("DE 1 is the secondary bitmap; it is generated automatically".into());
        }
    }

    // Bitmaps
    let mut bm = [0u8; 16];
    for (de, _) in &fields {
        let bit = (*de - 1) as usize;
        bm[bit / 8] |= 0x80 >> (bit % 8);
    }
    let secondary = fields.iter().any(|f| f.0 > 64);
    if secondary {
        bm[0] |= 0x80;
    }
    let bm_hex = to_hex(&bm[..if secondary { 16 } else { 8 }]);

    let mut body: Vec<u8> = Vec::new();
    let mut parts: Vec<Part> = Vec::new();
    body.extend_from_slice(mti.as_bytes());
    parts.push(Part { label: "MTI".into(), de: None, name: "Message Type Indicator".into(), offset: 0, len: 4, prefix: String::new(), value: mti.into() });
    body.extend_from_slice(bm_hex.as_bytes());
    parts.push(Part {
        label: "Bitmap".into(),
        de: None,
        name: if secondary { "Primary + secondary bitmap".into() } else { "Primary bitmap".into() },
        offset: 4,
        len: bm_hex.len(),
        prefix: String::new(),
        value: bm_hex.clone(),
    });

    for (de, value) in &fields {
        let spec = resolve_spec(*de, overrides).ok_or_else(|| format!("DE {de}: no spec defined"))?;
        let (prefix, data) = encode_field(*de, &spec, value, auto_pad)?;
        let offset = body.len();
        body.extend_from_slice(prefix.as_bytes());
        body.extend_from_slice(&data);
        let shown = if spec.kind == Kind::B { to_hex(&data) } else { lossy(&data) };
        parts.push(Part {
            label: format!("DE {de}"),
            de: Some(*de),
            name: de_name(*de).into(),
            offset,
            len: prefix.len() + data.len(),
            prefix,
            value: shown,
        });
    }
    Ok(Encoded { body, parts })
}

fn encode_field(de: u8, spec: &Spec, value: &str, auto_pad: bool) -> Result<(String, Vec<u8>), String> {
    let mut data: Vec<u8> = if spec.kind == Kind::B {
        from_hex(value).map_err(|e| format!("DE {de}: {e}"))?
    } else {
        value.as_bytes().to_vec()
    };
    if spec.kind == Kind::N && !data.iter().all(|b| b.is_ascii_digit()) {
        return Err(format!("DE {de}: '{value}' is not numeric (spec {})", spec_text(spec)));
    }
    if spec.prefix == 0 {
        if data.len() > spec.max_len {
            return Err(format!("DE {de}: value is {} long but the field is fixed at {} ({})", data.len(), spec.max_len, spec_text(spec)));
        }
        if data.len() < spec.max_len {
            if !auto_pad {
                return Err(format!("DE {de}: value is {} long but the field is fixed at {} (auto-pad is off)", data.len(), spec.max_len));
            }
            let missing = spec.max_len - data.len();
            match spec.kind {
                Kind::N => {
                    let mut padded = vec![b'0'; missing];
                    padded.extend_from_slice(&data);
                    data = padded;
                }
                Kind::B => data.extend(std::iter::repeat(0u8).take(missing)),
                _ => data.extend(std::iter::repeat(b' ').take(missing)),
            }
        }
        return Ok((String::new(), data));
    }
    if data.len() > spec.max_len {
        return Err(format!("DE {de}: value is {} long, max is {} ({})", data.len(), spec.max_len, spec_text(spec)));
    }
    let width = spec.prefix as usize;
    let limit = 10usize.pow(width as u32) - 1;
    if data.len() > limit {
        return Err(format!("DE {de}: {} does not fit in a {width}-digit length prefix", data.len()));
    }
    Ok((format!("{:0width$}", data.len(), width = width), data))
}

// ---------------------------------------------------------------------------------------------
// Decode
// ---------------------------------------------------------------------------------------------

pub struct Decoded {
    pub mti: String,
    pub parts: Vec<Part>,
    pub fields: Vec<(u8, String)>,
    pub trailing: usize,
    pub error: Option<String>,
}

pub fn decode(body: &[u8], overrides: &[SpecOverride]) -> Decoded {
    let mut d = Decoded { mti: String::new(), parts: Vec::new(), fields: Vec::new(), trailing: 0, error: None };
    if let Err(e) = decode_into(body, overrides, &mut d) {
        d.error = Some(e);
    }
    d
}

fn decode_into(body: &[u8], overrides: &[SpecOverride], d: &mut Decoded) -> Result<(), String> {
    let mut pos = 0usize;
    let take = |pos: &mut usize, n: usize, what: &str| -> Result<(usize, usize), String> {
        if *pos + n > body.len() {
            return Err(format!("message ends at byte {} but {what} needs {n} more byte(s) (have {})", body.len(), body.len().saturating_sub(*pos)));
        }
        let r = (*pos, *pos + n);
        *pos += n;
        Ok(r)
    };

    let (a, b) = take(&mut pos, 4, "the MTI")?;
    let mti = lossy(&body[a..b]);
    if !mti.bytes().all(|c| c.is_ascii_digit()) {
        return Err(format!("MTI '{mti}' is not 4 digits; is the header mode right?"));
    }
    d.mti = mti.clone();
    d.parts.push(Part { label: "MTI".into(), de: None, name: "Message Type Indicator".into(), offset: a, len: 4, prefix: String::new(), value: mti });

    let (a, b) = take(&mut pos, 16, "the primary bitmap (16 hex characters)")?;
    let mut bm = from_hex(&lossy(&body[a..b])).map_err(|e| format!("primary bitmap: {e}"))?;
    let secondary = bm[0] & 0x80 != 0;
    let mut bm_len = 16;
    if secondary {
        let (c, e) = take(&mut pos, 16, "the secondary bitmap (16 hex characters)")?;
        let sec = from_hex(&lossy(&body[c..e])).map_err(|e| format!("secondary bitmap: {e}"))?;
        bm.extend(sec);
        bm_len = 32;
    }
    d.parts.push(Part {
        label: "Bitmap".into(),
        de: None,
        name: if secondary { "Primary + secondary bitmap".into() } else { "Primary bitmap".into() },
        offset: a,
        len: bm_len,
        prefix: String::new(),
        value: lossy(&body[a..a + bm_len]),
    });

    let total_bits = bm.len() * 8;
    for bit in 2..=total_bits {
        let idx = bit - 1;
        if bm[idx / 8] & (0x80 >> (idx % 8)) == 0 {
            continue;
        }
        let de = bit as u8;
        let spec = resolve_spec(de, overrides).ok_or_else(|| format!("DE {de} is set in the bitmap but has no spec"))?;
        let start = pos;
        let mut prefix = String::new();
        let len = if spec.prefix == 0 {
            spec.max_len
        } else {
            let (p, q) = take(&mut pos, spec.prefix as usize, &format!("the length prefix of DE {de}"))?;
            prefix = lossy(&body[p..q]);
            prefix.parse::<usize>().map_err(|_| format!("DE {de}: length prefix '{prefix}' is not numeric"))?
        };
        let (v, w) = take(&mut pos, len, &format!("the value of DE {de} ({})", spec_text(&spec)))?;
        let raw = &body[v..w];
        let shown = if spec.kind == Kind::B { to_hex(raw) } else { lossy(raw) };
        d.parts.push(Part { label: format!("DE {de}"), de: Some(de), name: de_name(de).into(), offset: start, len: pos - start, prefix, value: shown.clone() });
        d.fields.push((de, shown));
    }
    d.trailing = body.len() - pos;
    if d.trailing > 0 {
        d.parts.push(Part {
            label: "Extra".into(),
            de: None,
            name: "Bytes after the last field".into(),
            offset: pos,
            len: d.trailing,
            prefix: String::new(),
            value: lossy(&body[pos..]),
        });
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Header (length prefix) handling
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HeaderMode {
    Ascii4,
    Binary2,
    None,
    Auto,
}

pub fn make_header(mode: HeaderMode, body_len: usize) -> Result<Vec<u8>, String> {
    match mode {
        HeaderMode::Ascii4 => {
            if body_len > 9999 {
                return Err(format!("message is {body_len} bytes; a 4-digit ASCII header holds at most 9999"));
            }
            Ok(format!("{body_len:04}").into_bytes())
        }
        HeaderMode::Binary2 => {
            if body_len > 0xFFFF {
                return Err(format!("message is {body_len} bytes; a 2-byte header holds at most 65535"));
            }
            Ok((body_len as u16).to_be_bytes().to_vec())
        }
        HeaderMode::None | HeaderMode::Auto => Ok(Vec::new()),
    }
}

/// Returns (header length, mode actually used).
pub fn detect_header(data: &[u8], mode: HeaderMode) -> (usize, HeaderMode) {
    match mode {
        HeaderMode::Ascii4 => (4.min(data.len()), HeaderMode::Ascii4),
        HeaderMode::Binary2 => (2.min(data.len()), HeaderMode::Binary2),
        HeaderMode::None => (0, HeaderMode::None),
        HeaderMode::Auto => {
            if data.len() > 4 && data[..4].iter().all(|b| b.is_ascii_digit()) {
                if let Ok(n) = lossy(&data[..4]).parse::<usize>() {
                    if n == data.len() - 4 {
                        return (4, HeaderMode::Ascii4);
                    }
                }
            }
            if data.len() > 2 && u16::from_be_bytes([data[0], data[1]]) as usize == data.len() - 2 {
                return (2, HeaderMode::Binary2);
            }
            (0, HeaderMode::None)
        }
    }
}

pub const RESPONSE_CODES: &[(&str, &str)] = &[
    ("00", "Successful"),
    ("05", "Undefined Error"),
    ("12", "Invalid Transaction"),
    ("13", "Invalid Amount"),
    ("14", "Customer Number Not Found"),
    ("25", "Unable to Locate Record on File"),
    ("30", "Invalid Message Format"),
    ("31", "Unknown Bank Code"),
    ("40", "Invalid Processing Code"),
    ("63", "Reversal Denied because payment not did yet"),
    ("68", "Time out when wait response"),
    ("90", "Cut off is in Progress"),
    ("91", "Host can't process"),
    ("94", "Duplicate reversal message"),
    ("96", "System Malfunction"),
];

pub fn rc_text(rc: &str) -> Option<&'static str> {
    RESPONSE_CODES.iter().find(|(c, _)| *c == rc).map(|(_, t)| *t)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(list: &[(u8, &str)]) -> Vec<(u8, String)> {
        list.iter().map(|(d, v)| (*d, v.to_string())).collect()
    }

    fn user_id_10() -> Vec<SpecOverride> {
        vec![
            SpecOverride { de: 43, kind: None, max_len: Some(10), prefix: None },
            SpecOverride { de: 62, kind: Some(Kind::N), max_len: Some(15), prefix: Some(3) },
        ]
    }

    // Reference messages produced by python-iso8583 (default_ascii) with a fixed clock.
    // Field values are dummies.
    #[test]
    fn sign_on_matches_python_reference() {
        let e = encode("0800", &f(&[(7, "1204023540"), (11, "000002"), (70, "001")]), &[], true).unwrap();
        assert_eq!(lossy(&e.body), "0800822000000000000004000000000000001204023540000002001");
    }

    #[test]
    fn inquiry_matches_python_reference() {
        let e = encode(
            "0200",
            &f(&[(3, "350011"), (11, "000001"), (43, ""), (48, "S09990000001"), (49, "360"), (62, "2026")]),
            &user_id_10(),
            true,
        )
        .unwrap();
        assert_eq!(lossy(&e.body), "02002020000000218004350011000001          012S099900000013600042026");
    }

    #[test]
    fn inquiry_with_optional_fields_matches_python_reference() {
        let e = encode(
            "0200",
            &f(&[
                (2, "09990000001"),
                (3, "350011"),
                (4, "000000000000"),
                (7, "1204023540"),
                (11, "000001"),
                (12, "093540"),
                (13, "1204"),
                (15, "1204"),
                (18, "6014"),
                (32, "999"),
                (37, "338093500001"),
                (41, "TERM1"),
                (43, "USR1"),
                (48, "S09990000001"),
                (49, "360"),
                (62, "2026"),
            ]),
            &user_id_10(),
            true,
        )
        .unwrap();
        assert_eq!(
            lossy(&e.body),
            "0200723A400108A180041109990000001350011000000000000120402354000000109354012041204601403999338093500001TERM1   USR1      012S099900000013600042026"
        );
    }

    #[test]
    fn decode_round_trip() {
        let fields = f(&[(3, "350011"), (11, "000001"), (43, ""), (48, "S09990000001"), (49, "360"), (62, "2026")]);
        let e = encode("0200", &fields, &user_id_10(), true).unwrap();
        let d = decode(&e.body, &user_id_10());
        assert!(d.error.is_none(), "{:?}", d.error);
        assert_eq!(d.mti, "0200");
        assert_eq!(d.fields.len(), 6);
        assert_eq!(d.fields[3].1, "S09990000001");
        assert_eq!(d.trailing, 0);
    }

    #[test]
    fn decode_pasted_request_without_header() {
        let raw = b"020062384001800100041600000000000000003500111208024702000027094702120860140399903999012S099900000010042026";
        assert_eq!(detect_header(raw, HeaderMode::Auto).0, 0);
        let d = decode(raw, &[]);
        assert!(d.error.is_none(), "{:?}", d.error);
        assert_eq!(d.mti, "0200");
        let got: Vec<(u8, &str)> = d.fields.iter().map(|(de, v)| (*de, v.as_str())).collect();
        assert_eq!(
            got,
            vec![
                (2, "0000000000000000"),
                (3, "350011"),
                (7, "1208024702"),
                (11, "000027"),
                (12, "094702"),
                (13, "1208"),
                (18, "6014"),
                (32, "999"),
                (33, "999"),
                (48, "S09990000001"),
                (62, "2026"),
            ]
        );
        assert_eq!(d.trailing, 0);
    }

    #[test]
    fn decode_secondary_bitmap() {
        let e = encode("0800", &f(&[(7, "1204023540"), (11, "000002"), (70, "001")]), &[], true).unwrap();
        let d = decode(&e.body, &[]);
        assert!(d.error.is_none());
        assert_eq!(d.fields.iter().map(|x| x.0).collect::<Vec<_>>(), vec![7, 11, 70]);
    }

    #[test]
    fn errors_are_specific() {
        assert!(encode("0200", &f(&[(3, "35A011")]), &[], true).unwrap_err().contains("not numeric"));
        assert!(encode("0200", &f(&[(3, "3500111")]), &[], true).unwrap_err().contains("fixed at 6"));
        assert!(encode("0200", &f(&[(3, "1"), (3, "2")]), &[], true).unwrap_err().contains("more than once"));
        assert!(encode("0200", &f(&[(1, "x")]), &[], true).unwrap_err().contains("secondary bitmap"));
        assert!(encode("02", &[], &[], true).is_err());
    }

    #[test]
    fn truncated_message_reports_partial_parts() {
        let d = decode(b"0200202000000021800435001", &[]);
        assert!(d.error.is_some());
        assert_eq!(d.parts.len(), 2);
    }

    #[test]
    fn header_detection() {
        assert_eq!(detect_header(b"0004ABCD", HeaderMode::Auto), (4, HeaderMode::Ascii4));
        assert_eq!(detect_header(&[0, 4, b'A', b'B', b'C', b'D'], HeaderMode::Auto), (2, HeaderMode::Binary2));
        assert_eq!(detect_header(b"0800....", HeaderMode::Auto), (0, HeaderMode::None));
    }

    #[test]
    fn binary_field_uses_hex_input() {
        let e = encode("0200", &f(&[(52, "0102030405060708")]), &[], true).unwrap();
        assert!(e.body.ends_with(&[1, 2, 3, 4, 5, 6, 7, 8]));
    }
}
