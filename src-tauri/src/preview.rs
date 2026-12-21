//! Localhost-only HTTP reverse proxy for the opt-in Built-in Preview & Design Mode.
//!
//! Only binds to `127.0.0.1` (ephemeral port) and only connects upstream to loopback (`127.0.0.1` / `::1`) on a
//! validated TCP port (`1..=65535`), refusing omher's own bridge port and active proxy ports. Arbitrary remote hosts
//! are never proxied.
//!
//! Each proxy instance generates a cryptographically random per-launch token (`getrandom`). Callers authenticate via
//! `/?__omher_token=<token>` followed by same-origin subresource checks on that proxy port. Unauthenticated or
//! cross-origin requests are refused with `403 Forbidden`.
//!
//! For `text/html` responses, the proxy drops `X-Frame-Options`, restricts `frame-ancestors` in CSP strictly to Tauri
//! and loopback origins, and injects a same-origin `<script src="/__omher_design_bridge_<token>.js">` tag (attaching
//! any upstream `script-src` CSP nonce) before `</body>`. Non-HTML responses pass through unmodified, and `Upgrade`
//! requests (such as Vite / Next.js HMR WebSockets) are tunnelled bidirectionally with half-close propagation and
//! immediate shutdown on proxy stop/quit.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IO_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_HTML_BYTES: usize = 16 * 1024 * 1024;
const MAX_REQ_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_ACTIVE_CONNS: usize = 64;

pub const BRIDGE_MARKER: &str = "data-omher-design-bridge";
pub const TOKEN_QUERY_KEY: &str = "__omher_token";
pub const TOKEN_COOKIE_NAME: &str = "__omher_preview_token";

/// Strict `frame-ancestors` policy allowing only Tauri webviews and loopback origins to embed the preview proxy.
pub const ALLOWED_FRAME_ANCESTORS: &str =
    "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost http://localhost:* http://127.0.0.1:*";

/// Design Mode picker script body served from `/__omher_design_bridge_<token>.js`.
/// Prefixed at serve time with `var PARENT_ORIGIN=<json>;` so `postMessage` checks and targets the validated parent origin.
const DESIGN_MODE_BRIDGE_BODY: &str = r##"(function(){if(window.__omherDesignBridge)return;window.__omherDesignBridge=true;var TARGET_ORIGIN=PARENT_ORIGIN||window.location.origin;var enabled=false,box=null,badge=null,hovered=null,touchStart=null;function cleanUrl(){try{var u=new URL(window.location.href);u.searchParams.delete("__omher_token");return u.toString();}catch(_){return "";}}function ensureOverlay(){if(!box){box=document.createElement("div");box.setAttribute("data-omher-design-overlay","1");box.style.cssText="position:fixed;pointer-events:none;z-index:2147483646;border:2px dashed #ec4899;background:rgba(236,72,153,0.08);border-radius:3px;box-sizing:border-box;display:none;transition:top 40ms ease,left 40ms ease,width 40ms ease,height 40ms ease;";document.documentElement.appendChild(box);}if(!badge){badge=document.createElement("div");badge.setAttribute("data-omher-design-overlay","1");badge.style.cssText="position:fixed;pointer-events:none;z-index:2147483647;background:#ec4899;color:#fff;font:600 11px/1.3 -apple-system,BlinkMacSystemFont,ui-monospace,monospace;padding:2px 6px;border-radius:4px;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;display:none;box-shadow:0 2px 8px rgba(0,0,0,0.28);";document.documentElement.appendChild(badge);}}function hideOverlay(){if(box)box.style.display="none";if(badge)badge.style.display="none";hovered=null;}function isOverlay(el){return !!(el&&el.closest&&el.closest("[data-omher-design-overlay]"));}function shortLabel(el){var s=el.tagName.toLowerCase();if(el.id)s+="#"+el.id;else if(el.classList&&el.classList.length){var cls=Array.prototype.slice.call(el.classList,0,2).join(".");if(cls)s+="."+cls;}return s;}function cssEsc(v){try{return CSS&&CSS.escape?CSS.escape(v):v.replace(/[^a-zA-Z0-9_-]/g,"\\$&");}catch(_){return v;}}function buildSelector(el){try{if(el.id)return "#"+cssEsc(el.id);var parts=[],cur=el,depth=0;while(cur&&cur.nodeType===1&&depth<4){var tag=cur.tagName.toLowerCase();if(cur.id){parts.unshift("#"+cssEsc(cur.id));break;}var part=tag;if(cur.classList&&cur.classList.length){var c=Array.prototype.slice.call(cur.classList,0,2).filter(function(x){return x&&x.length<40;}).map(cssEsc);if(c.length)part+="."+c.join(".");}var p=cur.parentElement;if(p){var sibs=Array.prototype.filter.call(p.children,function(ch){return ch.tagName===cur.tagName;});if(sibs.length>1)part+=":nth-of-type("+(sibs.indexOf(cur)+1)+")";}parts.unshift(part);if(tag==="body"||tag==="html")break;cur=p;depth++;}return parts.join(" > ");}catch(_){return el.tagName?el.tagName.toLowerCase():"";}}function extractSourceHint(el){try{var cur=el,steps=0;while(cur&&cur.nodeType===1&&steps<8){var attr=cur.getAttribute&&(cur.getAttribute("data-source")||cur.getAttribute("data-omher-source")||cur.getAttribute("data-component")||cur.getAttribute("data-testid"));if(attr)return attr;var keys=Object.keys(cur);for(var i=0;i<keys.length;i++){var k=keys[i];if(k.indexOf("__reactFiber$")===0||k.indexOf("__reactInternalInstance$")===0){var f=cur[k],hop=0;while(f&&hop<10){if(f._debugSource&&f._debugSource.fileName){var s=f._debugSource;return s.fileName+(s.lineNumber?":"+s.lineNumber:"")+(s.columnNumber?":"+s.columnNumber:"");}if(f.type&&typeof f.type==="function"){var n=f.type.displayName||f.type.name;if(n&&n.length>1)return "<"+n+">";}f=f.return;hop++;}}if(k==="__vueParentComponent"&&cur[k]&&cur[k].type){var vt=cur[k].type;if(vt.__file)return vt.__file;if(vt.name)return "<"+vt.name+">";}}cur=cur.parentElement;steps++;}}catch(_){}return "";}function collectStyles(el){var out={};try{var cs=window.getComputedStyle(el);var props=["display","position","color","backgroundColor","fontSize","fontWeight","fontFamily","padding","margin","borderRadius","gap","flexDirection","width","height"];for(var i=0;i<props.length;i++){var p=props[i],v=cs[p];if(v)out[p]=v;}}catch(_){}return out;}function updateOverlay(el){if(!enabled||!el||el.nodeType!==1||isOverlay(el)){hideOverlay();return;}ensureOverlay();hovered=el;var r=el.getBoundingClientRect();box.style.display="block";box.style.left=r.left+"px";box.style.top=r.top+"px";box.style.width=r.width+"px";box.style.height=r.height+"px";badge.textContent=shortLabel(el);badge.style.display="block";var bt=r.top-24;if(bt<4)bt=r.bottom+4;var bl=Math.max(4,Math.min(r.left,window.innerWidth-180));badge.style.left=bl+"px";badge.style.top=bt+"px";}function pickEl(el){if(!el||el.nodeType!==1||isOverlay(el))return;updateOverlay(el);var r=el.getBoundingClientRect();var text="";try{text=(el.innerText||el.textContent||"").trim().replace(/\s+/g," ").slice(0,160);}catch(_){}var classes=[];try{classes=Array.prototype.slice.call(el.classList||[],0,20);}catch(_){}var payload={tag:el.tagName.toLowerCase(),id:el.id||"",classes:classes,selector:buildSelector(el),text:text,styles:collectStyles(el),rect:{x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)},sourceHint:extractSourceHint(el),url:cleanUrl()};try{window.parent.postMessage({type:"omher-design-pick",payload:payload},TARGET_ORIGIN);}catch(_){}}function onMove(e){if(!enabled)return;updateOverlay(e.target);}function onLeave(){if(!enabled)return;hideOverlay();}function onClick(e){if(!enabled)return;var el=e.target;if(!el||el.nodeType!==1||isOverlay(el))return;e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();pickEl(el);}function onTouchStart(e){if(!enabled||!e.touches||e.touches.length!==1)return;var t=e.touches[0];touchStart={x:t.clientX,y:t.clientY,el:e.target};updateOverlay(e.target);}function onTouchMove(e){if(!enabled||!touchStart||!e.touches||e.touches.length!==1)return;var t=e.touches[0];if(Math.hypot(t.clientX-touchStart.x,t.clientY-touchStart.y)>10)touchStart=null;}function onTouchEnd(e){if(!enabled||!touchStart)return;var ts=touchStart;touchStart=null;var t=e.changedTouches&&e.changedTouches[0];if(t&&Math.hypot(t.clientX-ts.x,t.clientY-ts.y)>10)return;var el=t&&document.elementFromPoint?document.elementFromPoint(t.clientX,t.clientY):ts.el;if(!el||el.nodeType!==1||isOverlay(el))return;e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();pickEl(el);}function setEnabled(next){enabled=!!next;touchStart=null;if(enabled){document.addEventListener("mousemove",onMove,true);document.addEventListener("mouseleave",onLeave,true);document.addEventListener("click",onClick,true);document.addEventListener("touchstart",onTouchStart,true);document.addEventListener("touchmove",onTouchMove,true);document.addEventListener("touchend",onTouchEnd,true);document.documentElement.style.cursor="crosshair";}else{document.removeEventListener("mousemove",onMove,true);document.removeEventListener("mouseleave",onLeave,true);document.removeEventListener("click",onClick,true);document.removeEventListener("touchstart",onTouchStart,true);document.removeEventListener("touchmove",onTouchMove,true);document.removeEventListener("touchend",onTouchEnd,true);document.documentElement.style.cursor="";hideOverlay();}}window.addEventListener("message",function(e){if(!e||e.source!==window.parent)return;if(PARENT_ORIGIN&&e.origin!==PARENT_ORIGIN)return;if(e.data&&e.data.type==="omher-design-mode"){setEnabled(!!e.data.enabled);}});try{window.parent.postMessage({type:"omher-design-ready",url:cleanUrl()},TARGET_ORIGIN);}catch(_){}})();"##;

/// Generate a 32-hex-character (128-bit) cryptographically random proxy token.
pub fn generate_token() -> Result<String, String> {
    let mut buf = [0u8; 16];
    getrandom::fill(&mut buf).map_err(|e| format!("could not generate preview proxy token: {e}"))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// Constant-time ASCII string equality for proxy tokens.
fn ct_eq(a: &str, b: &str) -> bool {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Build the served bridge JS payload with the validated parent origin embedded.
pub fn build_bridge_script(parent_origin: Option<&str>) -> String {
    let origin_json = serde_json::to_string(parent_origin.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    format!("var PARENT_ORIGIN={origin_json};{DESIGN_MODE_BRIDGE_BODY}")
}

/// Build the same-origin proxy path that serves the Design Mode bridge JS.
pub fn bridge_script_path(token: &str) -> String {
    format!("/__omher_design_bridge_{token}.js")
}

/// Validate that a TCP port is in the legal non-zero range (`1..=65535`).
pub fn validate_local_port(port: u16) -> Result<u16, String> {
    if port == 0 {
        return Err("preview proxy requires a valid TCP port (1-65535)".into());
    }
    Ok(port)
}

/// Strictly validate that a hostname is loopback (`127.0.0.1`, `localhost`, or `::1`).
/// Arbitrary remote hosts are rejected.
pub fn validate_local_host(host: &str) -> Result<(), String> {
    let trimmed = host.trim();
    let bare = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    if bare == "127.0.0.1" || bare == "::1" || bare.eq_ignore_ascii_case("localhost") {
        Ok(())
    } else {
        Err(format!("preview proxy only allows loopback hosts, refused: {host}"))
    }
}

/// Strictly validate that `parent_origin` is a Tauri webview origin or an `http://` loopback origin.
/// Rejects arbitrary web origins, credentials, paths, queries, fragments, and control characters.
pub fn validate_parent_origin(origin: &str) -> Result<String, String> {
    let trimmed = origin.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("invalid preview parent origin".into());
    }
    if trimmed == "tauri://localhost"
        || trimmed == "http://tauri.localhost"
        || trimmed == "https://tauri.localhost"
    {
        return Ok(trimmed.to_string());
    }
    let Some(authority) = trimmed.strip_prefix("http://") else {
        return Err(format!("preview parent origin must be Tauri or http loopback, refused: {origin}"));
    };
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
        || authority.contains('\\')
    {
        return Err(format!("invalid preview parent origin: {origin}"));
    }
    let (host, port_opt) = if let Some(rest) = authority.strip_prefix('[') {
        let Some((ipv6, after)) = rest.split_once(']') else {
            return Err(format!("invalid IPv6 host in preview parent origin: {origin}"));
        };
        let port = if after.is_empty() {
            None
        } else if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else {
            return Err(format!("invalid port in preview parent origin: {origin}"));
        };
        (format!("[{ipv6}]"), port)
    } else if let Some((h, p)) = authority.split_once(':') {
        (h.to_string(), Some(p))
    } else {
        (authority.to_string(), None)
    };
    validate_local_host(&host)?;
    if let Some(p) = port_opt {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("invalid port in preview parent origin: {origin}"));
        }
        let port_num: u16 = p
            .parse()
            .map_err(|_| format!("invalid port in preview parent origin: {origin}"))?;
        validate_local_port(port_num)?;
    }
    Ok(trimmed.to_string())
}

/// Whether a `Content-Type` header value represents an HTML document.
pub fn is_html_content_type(content_type: &str) -> bool {
    let mime = content_type.split(';').next().unwrap_or("").trim();
    mime.eq_ignore_ascii_case("text/html") || mime.eq_ignore_ascii_case("application/xhtml+xml")
}

/// Whether a response header blocks same-app iframe embedding on localhost and should be dropped completely.
pub fn should_strip_response_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("x-frame-options")
}

/// A more specific script directive without a nonce takes precedence over any fallback.
pub fn extract_script_nonce_csp(csp: &str) -> Option<String> {
    for name in ["script-src-elem", "script-src", "default-src"] {
        for dir in csp.split(';') {
            let mut parts = dir.split_ascii_whitespace();
            if !parts.next().is_some_and(|key| key.eq_ignore_ascii_case(name)) {
                continue;
            }
            return parts.find_map(|tok| {
                let prefix = tok.get(..7)?;
                if !prefix.eq_ignore_ascii_case("'nonce-") {
                    return None;
                }
                let val = tok[7..].strip_suffix('\'')?;
                (!val.is_empty()
                    && val.len() <= 256
                    && val.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-')))
                    .then(|| val.to_string())
            });
        }
    }
    None
}

/// Replace any `frame-ancestors` directive in a `Content-Security-Policy` value with [`ALLOWED_FRAME_ANCESTORS`],
/// restricting iframe embedding strictly to Tauri webviews and loopback origins (never arbitrary web origins).
pub fn rewrite_frame_ancestors_csp(value: &str) -> String {
    let mut kept: Vec<&str> = value
        .split(';')
        .map(str::trim)
        .filter(|dir| {
            if dir.is_empty() {
                return false;
            }
            let first = dir.split_whitespace().next().unwrap_or("");
            !first.eq_ignore_ascii_case("frame-ancestors")
        })
        .collect();
    kept.push(ALLOWED_FRAME_ANCESTORS);
    kept.join("; ")
}

/// Inject the external Design Mode bridge `<script src="/__omher_design_bridge_<token>.js">` tag before `</body>`
/// (case-insensitive), falling back to `</html>` or append. Attaches `nonce="..."` when the upstream CSP specifies one.
/// Idempotent: if the marker is already present, returns the input unchanged.
pub fn inject_design_bridge(html: &[u8], token: &str, nonce: Option<&str>) -> Vec<u8> {
    if find_ascii_case_insensitive(html, BRIDGE_MARKER.as_bytes()).is_some() {
        return html.to_vec();
    }
    let src = bridge_script_path(token);
    let tag = match nonce {
        Some(n) => format!(r#"<script {BRIDGE_MARKER}="1" nonce="{n}" src="{src}"></script>"#),
        None => format!(r#"<script {BRIDGE_MARKER}="1" src="{src}"></script>"#),
    };
    let script = tag.as_bytes();
    let insert_at = rfind_ascii_case_insensitive(html, b"</body>")
        .or_else(|| rfind_ascii_case_insensitive(html, b"</html>"))
        .unwrap_or(html.len());
    let mut out = Vec::with_capacity(html.len() + script.len());
    out.extend_from_slice(&html[..insert_at]);
    out.extend_from_slice(script);
    out.extend_from_slice(&html[insert_at..]);
    out
}

fn find_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|w| w.eq_ignore_ascii_case(needle))
}

fn rfind_ascii_case_insensitive(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .rposition(|w| w.eq_ignore_ascii_case(needle))
}

/// Decode an HTTP/1.1 `Transfer-Encoding: chunked` payload into contiguous bytes.
pub fn decode_chunked(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < input.len() {
        let line_end = find_crlf(&input[pos..]).ok_or_else(|| "malformed chunk size line".to_string())?;
        let line = std::str::from_utf8(&input[pos..pos + line_end]).map_err(|_| "non-utf8 chunk size".to_string())?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        if !size_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("invalid chunk size".into());
        }
        let size = usize::from_str_radix(size_hex, 16).map_err(|_| format!("invalid chunk size: {size_hex}"))?;
        pos += line_end + 2;
        if size == 0 {
            // Complete trailer section, including the final empty line. One response per connection.
            loop {
                let end = find_crlf(&input[pos..]).ok_or("incomplete chunk trailer")?;
                let trailer = &input[pos..pos + end];
                pos += end + 2;
                if trailer.is_empty() {
                    return if pos == input.len() { Ok(out) } else { Err("extra bytes after last chunk".into()) };
                }
                if !trailer.contains(&b':') || trailer.contains(&b'\r') || trailer.contains(&b'\n') {
                    return Err("invalid chunk trailer".into());
                }
            }
        }
        let end = pos
            .checked_add(size)
            .filter(|&e| e <= input.len())
            .ok_or_else(|| "truncated chunk body".to_string())?;
        out.extend_from_slice(&input[pos..end]);
        if !input[end..].starts_with(b"\r\n") {
            return Err("missing chunk delimiter".into());
        }
        pos = end + 2;
    }
    Err("missing last chunk".into())
}

fn find_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\r\n")
}

/// Extract `__omher_token` from a request target's query string and return `(token, cleaned_target)`.
fn strip_query_token(target: &str) -> (Option<String>, String) {
    let Some((path, query)) = target.split_once('?') else {
        return (None, target.to_string());
    };
    let mut found: Option<String> = None;
    let mut kept = Vec::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        if let Some((k, v)) = pair.split_once('=') {
            if k == TOKEN_QUERY_KEY {
                if found.is_none() {
                    found = Some(v.to_string());
                }
                continue;
            }
        } else if pair == TOKEN_QUERY_KEY {
            continue;
        }
        kept.push(pair);
    }
    if kept.is_empty() {
        (found, path.to_string())
    } else {
        (found, format!("{path}?{}", kept.join("&")))
    }
}

/// Preview cookies from older builds can still be present on every loopback port.
fn upstream_cookie(headers: &[(String, String)]) -> (Option<String>, bool) {
    let mut legacy = false;
    let mut kept = Vec::new();
    for (k, v) in headers {
        if !k.eq_ignore_ascii_case("cookie") {
            continue;
        }
        for part in v.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            if is_preview_cookie(part) {
                legacy = true;
            } else {
                kept.push(part);
            }
        }
    }
    ((!kept.is_empty()).then(|| kept.join("; ")), legacy)
}

fn is_preview_cookie(value: &str) -> bool {
    value.split_once('=').map_or(value, |(name, _)| name).trim() == TOKEN_COOKIE_NAME
}

fn is_proxy_origin(val: &str, proxy_port: u16) -> bool {
    let trimmed = val.trim();
    trimmed == format!("http://127.0.0.1:{proxy_port}") || trimmed == format!("http://localhost:{proxy_port}")
}

fn is_proxy_referer(val: &str, proxy_port: u16) -> bool {
    let trimmed = val.trim();
    for host in ["127.0.0.1", "localhost"] {
        let base = format!("http://{host}:{proxy_port}");
        if trimmed == base || trimmed.starts_with(&format!("{base}/")) {
            return true;
        }
    }
    false
}

/// Resolve Location the way a browser does before adding the grant. Checking a
/// leading slash alone cannot distinguish a path from another authority.
fn rewrite_location(val: &str, path: &str, target_port: u16, proxy_port: u16, attach_token: Option<&str>) -> String {
    let Ok(base) = tauri::Url::parse(&format!("http://127.0.0.1:{proxy_port}{path}")) else {
        return val.to_string();
    };
    let Ok(mut dest) = base.join(val) else { return val.to_string() };
    if dest.scheme() != "http" || !dest.username().is_empty() || dest.password().is_some() {
        return val.to_string();
    }
    if dest.port_or_known_default() == Some(target_port)
        && matches!(dest.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
    {
        if dest.set_host(Some("127.0.0.1")).is_err() || dest.set_port(Some(proxy_port)).is_err() {
            return val.to_string();
        }
    }
    if dest.origin() != base.origin() {
        return val.to_string();
    }
    if let Some(token) = attach_token {
        dest.query_pairs_mut().append_pair(TOKEN_QUERY_KEY, token);
    }
    dest.into()
}

/// Rewrite `Origin` / `Referer` from the proxy address to `http://localhost:<target_port>`.
fn rewrite_origin(val: &str, proxy_port: u16, target_port: u16) -> String {
    let (_, val) = strip_query_token(val);
    for host in ["127.0.0.1", "localhost"] {
        let prefix = format!("http://{host}:{proxy_port}");
        if let Some(rest) = val.strip_prefix(&prefix) {
            if rest.is_empty() || rest.starts_with('/') {
                return format!("http://localhost:{target_port}{rest}");
            }
        }
    }
    val
}

/// Each endpoint is tracked before its first read or write, including ordinary HTTP.
/// A late registration after stop observes a closed registry under the same lock.
struct TunnelRegistry {
    active: Mutex<Option<BTreeMap<u64, TcpStream>>>,
    next_id: AtomicU64,
}

impl TunnelRegistry {
    fn new() -> Self {
        Self {
            active: Mutex::new(Some(BTreeMap::new())),
            next_id: AtomicU64::new(0),
        }
    }

    fn register(&self, stream: &TcpStream) -> io::Result<TunnelGuard<'_>> {
        let copy = stream.try_clone()?;
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let sockets = active.as_mut().ok_or_else(|| io::Error::other("preview stopped"))?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        sockets.insert(id, copy);
        Ok(TunnelGuard { registry: self, id })
    }

    fn shutdown_in_registration_order(&self) {
        let drained = self.active.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(sockets) = drained {
            for socket in sockets.into_values() {
                let _ = socket.shutdown(Shutdown::Both);
            }
        }
    }
}

struct TunnelGuard<'a> {
    registry: &'a TunnelRegistry,
    id: u64,
}

impl Drop for TunnelGuard<'_> {
    fn drop(&mut self) {
        let mut active = self.registry.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sockets) = active.as_mut() {
            sockets.remove(&self.id);
        }
    }
}

struct ConnGuard(Arc<AtomicUsize>);

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

struct ProxyConfig {
    target_port: u16,
    proxy_port: u16,
    token: String,
    parent_origin: Option<String>,
    stop: Arc<AtomicBool>,
    authenticated: Arc<AtomicBool>,
    active_conns: Arc<AtomicUsize>,
    tunnels: Arc<TunnelRegistry>,
    forbidden: Arc<dyn Fn(u16) -> bool + Send + Sync>,
}

struct RunningProxy {
    proxy_port: u16,
    token: String,
    parent_origin: Option<String>,
    stop: Arc<AtomicBool>,
    tunnels: Arc<TunnelRegistry>,
}

/// Registry of active localhost preview proxies, keyed by upstream target port.
pub struct PreviewProxies {
    active: Mutex<HashMap<u16, RunningProxy>>,
    forbidden: Arc<dyn Fn(u16) -> bool + Send + Sync>,
}

impl Default for PreviewProxies {
    fn default() -> Self {
        Self::with_forbidden_check(|_| false)
    }
}

impl PreviewProxies {
    /// Construct a preview proxy registry with a dynamic forbidden-port predicate (e.g., omher's own bridge port).
    pub fn with_forbidden_check<F>(forbidden: F) -> Self
    where
        F: Fn(u16) -> bool + Send + Sync + 'static,
    {
        Self {
            active: Mutex::new(HashMap::new()),
            forbidden: Arc::new(forbidden),
        }
    }

    /// Start (or reuse) a loopback-only authenticated HTTP proxy for `http://127.0.0.1:<target_port>`.
    /// Returns `http://127.0.0.1:<proxy_port>/?__omher_token=<token>`.
    pub fn start(&self, target_port: u16, parent_origin: Option<String>) -> Result<String, String> {
        self.start_with(target_port, parent_origin, || TcpListener::bind(("127.0.0.1", 0)))
    }

    fn start_with(
        &self,
        target_port: u16,
        parent_origin: Option<String>,
        bind: impl FnOnce() -> io::Result<TcpListener>,
    ) -> Result<String, String> {
        let target_port = validate_local_port(target_port)?;
        if (self.forbidden)(target_port) {
            return Err(format!("refused to proxy omher's own bridge port :{target_port}"));
        }
        let validated_origin = match parent_origin {
            Some(ref o) if !o.trim().is_empty() => Some(validate_parent_origin(o)?),
            _ => None,
        };

        // CSP frame-ancestors cannot express an IPv6 literal. An IPv6
        // upstream is still supported behind the IPv4 proxy.
        if validated_origin.as_deref().is_some_and(|o| o.starts_with("http://[")) {
            return Err("preview requires a localhost or 127.0.0.1 parent window".into());
        }

        let old_to_stop;
        let url = {
            let mut map = self.active.lock().unwrap_or_else(|e| e.into_inner());
            crate::session_end::may_start()?;
            if map.values().any(|p| p.proxy_port == target_port && !p.stop.load(Ordering::Acquire)) {
                return Err(format!("refused to proxy preview proxy port :{target_port}"));
            }
            if let Some(existing) = map.get(&target_port) {
                if !existing.stop.load(Ordering::Acquire) && existing.parent_origin == validated_origin {
                    return Ok(format!(
                        "http://127.0.0.1:{}/?{TOKEN_QUERY_KEY}={}",
                        existing.proxy_port, existing.token
                    ));
                }
            }
            let token = generate_token()?;
            let listener = bind()
                .map_err(|e| format!("could not bind local preview proxy: {e}"))?;
            let proxy_port = listener
                .local_addr()
                .map_err(|e| format!("could not read proxy address: {e}"))?
                .port();
            if proxy_port == target_port || map.contains_key(&proxy_port) {
                return Err("preview listener overlaps a target port".into());
            }
            let stop = Arc::new(AtomicBool::new(false));
            let tunnels = Arc::new(TunnelRegistry::new());

            let cfg = Arc::new(ProxyConfig {
                target_port,
                proxy_port,
                token: token.clone(),
                parent_origin: validated_origin.clone(),
                stop: Arc::clone(&stop),
                authenticated: Arc::new(AtomicBool::new(false)),
                active_conns: Arc::new(AtomicUsize::new(0)),
                tunnels: Arc::clone(&tunnels),
                forbidden: Arc::clone(&self.forbidden),
            });

            thread::Builder::new()
                .name(format!("omher-preview-{target_port}"))
                .spawn(move || accept_loop(listener, cfg))
                .map_err(|e| format!("could not spawn preview proxy thread: {e}"))?;

            let url = format!("http://127.0.0.1:{proxy_port}/?{TOKEN_QUERY_KEY}={token}");
            old_to_stop = map.insert(
                target_port,
                RunningProxy {
                    proxy_port,
                    token,
                    parent_origin: validated_origin,
                    stop,
                    tunnels,
                },
            );
            url
        };

        if let Some(old) = old_to_stop {
            signal_stop(&old);
        }
        Ok(url)
    }

    /// Stop the proxy serving `target_port`, if one is running.
    pub fn stop(&self, target_port: u16) {
        let removed = {
            let mut map = self.active.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&target_port)
        };
        if let Some(p) = removed {
            signal_stop(&p);
        }
    }

    /// Stop every running preview proxy (called on app quit).
    pub fn stop_all(&self) {
        let all: Vec<RunningProxy> = {
            let mut map = self.active.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, v)| v).collect()
        };
        for p in all {
            signal_stop(&p);
        }
    }
}

fn signal_stop(p: &RunningProxy) {
    p.stop.store(true, Ordering::Release);
    p.tunnels.shutdown_in_registration_order();
    // Wake the blocking `accept()` on loopback so the thread exits promptly.
    let _ = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], p.proxy_port)),
        Duration::from_millis(100),
    );
}

fn accept_loop(listener: TcpListener, cfg: Arc<ProxyConfig>) {
    for stream in listener.incoming() {
        if cfg.stop.load(Ordering::Acquire) {
            break;
        }
        let Ok(client) = stream else {
            continue;
        };
        let prev = cfg.active_conns.fetch_add(1, Ordering::AcqRel);
        if prev >= MAX_ACTIVE_CONNS {
            cfg.active_conns.fetch_sub(1, Ordering::AcqRel);
            drop(client);
            continue;
        }
        let cfg_conn = Arc::clone(&cfg);
        let guard = ConnGuard(Arc::clone(&cfg.active_conns));
        if thread::Builder::new()
            .name(format!("omher-preview-conn-{}", cfg.target_port))
            .spawn(move || {
                let _guard = guard;
                if !cfg_conn.stop.load(Ordering::Acquire) {
                    let _ = handle_connection(client, &cfg_conn);
                }
            })
            .is_err()
        {
            // guard dropped here if spawn failed
        }
    }
}

fn connect_loopback(target_port: u16, stop: &AtomicBool) -> io::Result<TcpStream> {
    let v4 = SocketAddr::from(([127, 0, 0, 1], target_port));
    match TcpStream::connect_timeout(&v4, CONNECT_TIMEOUT) {
        Ok(s) => Ok(s),
        Err(e) if stop.load(Ordering::Acquire) => Err(e),
        Err(e) => {
            let v6 = SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], target_port));
            TcpStream::connect_timeout(&v6, CONNECT_TIMEOUT).or(Err(e))
        }
    }
}

fn read_bounded_http_line<R: BufRead>(reader: &mut R, remaining: usize) -> io::Result<Option<(String, usize)>> {
    let mut buf = Vec::new();
    let n = reader.take((remaining + 1) as u64).read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > remaining {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "headers too large"));
    }
    if buf.last() != Some(&b'\n') {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "incomplete header line"));
    }
    let s = String::from_utf8(buf).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "non-utf8 header"))?;
    Ok(Some((s, n)))
}

fn read_http_head<R: BufRead>(reader: &mut R) -> io::Result<(String, Vec<(String, String)>)> {
    let Some((first_raw, first_n)) = read_bounded_http_line(reader, MAX_HEADER_BYTES)? else {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "empty stream"));
    };
    let first = first_raw.trim_end_matches(&['\r', '\n'][..]).to_string();
    let mut total = first_n;
    let mut headers = Vec::new();
    loop {
        let Some((line, n)) = read_bounded_http_line(reader, MAX_HEADER_BYTES.saturating_sub(total))? else {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "incomplete headers"));
        };
        total += n;
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    Ok((first, headers))
}

fn write_error_response(client: &mut TcpStream, status: &str, message: &str) {
    let body = format!("<!doctype html><html><body><pre>{message}</pre></body></html>");
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Security-Policy: {ALLOWED_FRAME_ANCESTORS}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = client.write_all(resp.as_bytes());
    let _ = client.flush();
}

fn upstream_error(cfg: &ProxyConfig, mut client: TcpStream, message: &str) {
    if !cfg.stop.load(Ordering::Acquire) {
        write_error_response(&mut client, "502 Bad Gateway", message);
    }
}

fn read_preview_html(reader: impl Read, headers: &[(String, String)]) -> Result<Vec<u8>, &'static str> {
    let mut length = None;
    let mut chunked = false;
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return Err("Invalid HTML content length");
            }
            length = Some(value.parse::<usize>().map_err(|_| "Invalid HTML content length")?);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if chunked || !value.trim().eq_ignore_ascii_case("chunked") {
                return Err("Unsupported HTML transfer encoding");
            }
            chunked = true;
        }
    }
    if length.is_some() && chunked {
        return Err("Ambiguous HTML response framing");
    }
    if length.is_some_and(|len| len > MAX_HTML_BYTES) {
        return Err("HTML response exceeds preview limit");
    }
    let mut raw = Vec::new();
    let limit = length.unwrap_or(MAX_HTML_BYTES + 1);
    reader.take(limit as u64).read_to_end(&mut raw).map_err(|_| "Could not read HTML response")?;
    if raw.len() > MAX_HTML_BYTES {
        return Err("HTML response exceeds preview limit");
    }
    if length.is_some_and(|len| raw.len() != len) {
        return Err("Incomplete HTML response");
    }
    if chunked {
        return decode_chunked(&raw).map_err(|_| "Invalid chunked HTML response");
    }
    Ok(raw)
}

fn handle_connection(client: TcpStream, cfg: &ProxyConfig) -> io::Result<()> {
    let target_port = cfg.target_port;
    let proxy_port = cfg.proxy_port;

    let _client_guard = cfg.tunnels.register(&client)?;
    client.set_read_timeout(Some(IO_TIMEOUT))?;
    client.set_write_timeout(Some(IO_TIMEOUT))?;

    let mut client_reader = BufReader::new(client.try_clone()?);
    let (req_line, req_headers) = match read_http_head(&mut client_reader) {
        Ok(h) => h,
        Err(e) if e.kind() == io::ErrorKind::InvalidData => {
            let mut c = client;
            write_error_response(&mut c, "431 Request Header Fields Too Large", "Request headers exceed limit");
            return Ok(());
        }
        Err(_) => return Ok(()),
    };

    // Parse and validate HTTP request line (`METHOD /target HTTP/1.x`).
    let mut parts = req_line.split_whitespace();
    let (Some(method), Some(raw_target), Some(http_version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        let mut c = client;
        write_error_response(&mut c, "400 Bad Request", "Malformed HTTP request line");
        return Ok(());
    };
    if !raw_target.starts_with('/') || !http_version.starts_with("HTTP/1.") {
        let mut c = client;
        write_error_response(&mut c, "400 Bad Request", "Preview proxy requires origin-form HTTP/1.x requests");
        return Ok(());
    }

    // Strict Host validation: require exactly one Host header and require it to be loopback (DNS rebinding guard).
    let host_headers: Vec<&str> = req_headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.as_str())
        .collect();
    if host_headers.len() != 1 {
        let mut c = client;
        write_error_response(&mut c, "400 Bad Request", "Preview proxy requires exactly one Host header");
        return Ok(());
    }
    let host_val = host_headers[0];
    let host_only = if host_val.starts_with('[') {
        host_val.split(']').next().map(|s| format!("{s}]")).unwrap_or_default()
    } else {
        host_val.split(':').next().unwrap_or("").to_string()
    };
    if validate_local_host(&host_only).is_err() {
        let mut c = client;
        write_error_response(&mut c, "403 Forbidden", "Preview proxy only accepts loopback Host headers");
        return Ok(());
    }

    // Reject chunked request bodies and enforce strict Content-Length validation.
    if req_headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding"))
    {
        let mut c = client;
        write_error_response(
            &mut c,
            "411 Length Required",
            "Chunked request bodies are not supported by the preview proxy",
        );
        return Ok(());
    }
    let content_lengths: Vec<&str> = req_headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .map(|(_, v)| v.as_str())
        .collect();
    if content_lengths.len() > 1 {
        let mut c = client;
        write_error_response(&mut c, "400 Bad Request", "Multiple Content-Length headers are not allowed");
        return Ok(());
    }
    let req_content_len: usize = if let Some(cl_raw) = content_lengths.first() {
        let trimmed = cl_raw.trim();
        if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
            let mut c = client;
            write_error_response(&mut c, "400 Bad Request", "Invalid Content-Length header");
            return Ok(());
        }
        let parsed = match trimmed.parse::<u64>() {
            Ok(n) => n,
            Err(_) => {
                let mut c = client;
                write_error_response(&mut c, "413 Payload Too Large", "Request body exceeds maximum size");
                return Ok(());
            }
        };
        if parsed > MAX_REQ_BODY_BYTES as u64 {
            let mut c = client;
            write_error_response(&mut c, "413 Payload Too Large", "Request body exceeds maximum size");
            return Ok(());
        }
        parsed as usize
    } else {
        0
    };

    // Serve the same-origin Design Mode bridge script at `/__omher_design_bridge_<token>.js`.
    let path_only = raw_target.split('?').next().unwrap_or(raw_target);
    let expected_bridge_path = bridge_script_path(&cfg.token);
    if (method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD"))
        && ct_eq(path_only, &expected_bridge_path)
    {
        let js = build_bridge_script(cfg.parent_origin.as_deref());
        let mut c = client;
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/javascript; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            js.len()
        );
        c.write_all(head.as_bytes())?;
        if !method.eq_ignore_ascii_case("HEAD") {
            c.write_all(js.as_bytes())?;
        }
        c.flush()?;
        return Ok(());
    }

    // Cookies are shared across ports. Keep this grant scoped to the current proxy.
    let (query_token, clean_target) = strip_query_token(raw_target);
    let (clean_cookie, expire_legacy) = upstream_cookie(&req_headers);
    let has_valid_query_token = query_token.as_deref().is_some_and(|t| ct_eq(t, &cfg.token));

    let origin_hdr = req_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("origin"))
        .map(|(_, v)| v.as_str());
    let referer_hdr = req_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("referer"))
        .map(|(_, v)| v.as_str());
    let sec_fetch_site = req_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("sec-fetch-site"))
        .map(|(_, v)| v.as_str());

    let origin_conflict = origin_hdr.is_some_and(|o| !is_proxy_origin(o, proxy_port));
    let referer_conflict = referer_hdr.is_some_and(|r| !is_proxy_referer(r, proxy_port));
    let sec_fetch_cross_site = sec_fetch_site.is_some_and(|s| s.trim().eq_ignore_ascii_case("cross-site"));

    if !has_valid_query_token && (origin_conflict || referer_conflict || sec_fetch_cross_site) {
        let mut c = client;
        write_error_response(&mut c, "403 Forbidden", "Preview proxy refused cross-site request");
        return Ok(());
    }

    let same_origin_subresource = if cfg.authenticated.load(Ordering::Acquire) {
        let has_proxy_origin = origin_hdr.is_some_and(|o| is_proxy_origin(o, proxy_port));
        let has_proxy_referer = referer_hdr.is_some_and(|r| is_proxy_referer(r, proxy_port));
        let is_sec_same_origin = sec_fetch_site.is_some_and(|s| s.trim().eq_ignore_ascii_case("same-origin"));

        !origin_conflict && !referer_conflict && (has_proxy_origin || has_proxy_referer || is_sec_same_origin)
    } else {
        false
    };

    if has_valid_query_token {
        cfg.authenticated.store(true, Ordering::Release);
    }

    if !has_valid_query_token && !same_origin_subresource {
        let mut c = client;
        write_error_response(&mut c, "403 Forbidden", "Preview proxy requires a valid session token");
        return Ok(());
    }

    // Re-check forbidden port dynamically (e.g. if omher's bridge restarted onto this port).
    if (cfg.forbidden)(target_port) {
        let mut c = client;
        write_error_response(&mut c, "403 Forbidden", "Refused to proxy omher bridge port");
        return Ok(());
    }

    let forward_req_line = format!("{method} {clean_target} {http_version}");
    let is_upgrade = req_headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("upgrade"));

    if cfg.stop.load(Ordering::Acquire) {
        return Ok(());
    }
    let mut upstream = match connect_loopback(target_port, &cfg.stop) {
        Ok(s) => s,
        Err(e) => {
            upstream_error(cfg, client, &format!("Could not reach localhost:{target_port} ({e})"));
            return Ok(());
        }
    };

    let _upstream_guard = cfg.tunnels.register(&upstream)?;
    upstream.set_read_timeout(Some(IO_TIMEOUT))?;
    upstream.set_write_timeout(Some(IO_TIMEOUT))?;
    if is_upgrade {
        let mut head = format!("{forward_req_line}\r\n");
        let mut wrote_cookie = false;
        for (k, v) in &req_headers {
            if k.eq_ignore_ascii_case("host") {
                head.push_str(&format!("Host: localhost:{target_port}\r\n"));
            } else if k.eq_ignore_ascii_case("cookie") {
                if !wrote_cookie {
                    wrote_cookie = true;
                    if let Some(ref cc) = clean_cookie {
                        head.push_str(&format!("Cookie: {cc}\r\n"));
                    }
                }
            } else if k.eq_ignore_ascii_case("origin") || k.eq_ignore_ascii_case("referer") {
                head.push_str(&format!("{k}: {}\r\n", rewrite_origin(v, proxy_port, target_port)));
            } else {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
        }
        head.push_str("\r\n");
        upstream.write_all(head.as_bytes())?;
        let buffered = client_reader.buffer().to_vec();
        if !buffered.is_empty() {
            upstream.write_all(&buffered)?;
        }
        upstream.flush()?;

        // The handshake request has been written. HMR connections can now stay idle.
        client.set_read_timeout(None)?;
        client.set_write_timeout(None)?;
        upstream.set_read_timeout(None)?;
        upstream.set_write_timeout(None)?;
        let mut c_read = client_reader.into_inner();
        drop(client);
        let mut c_write = c_read.try_clone()?;
        let mut u_read = upstream.try_clone()?;
        let mut u_write = upstream;

        let t1 = thread::Builder::new().spawn(move || {
            let _ = io::copy(&mut c_read, &mut u_write);
            let _ = u_write.shutdown(Shutdown::Write);
        })?;
        let _ = io::copy(&mut u_read, &mut c_write);
        let _ = c_write.shutdown(Shutdown::Write);
        let _ = t1.join();
        return Ok(());
    }


    // Forward HTTP request with loopback host and identity encoding so HTML can be inspected.
    let mut out_req = format!("{forward_req_line}\r\n");
    let mut wrote_cookie = false;
    for (k, v) in &req_headers {
        if k.eq_ignore_ascii_case("host") {
            out_req.push_str(&format!("Host: localhost:{target_port}\r\n"));
        } else if k.eq_ignore_ascii_case("accept-encoding") || k.eq_ignore_ascii_case("connection") {
            continue;
        } else if k.eq_ignore_ascii_case("cookie") {
            if !wrote_cookie {
                wrote_cookie = true;
                if let Some(ref cc) = clean_cookie {
                    out_req.push_str(&format!("Cookie: {cc}\r\n"));
                }
            }
        } else if k.eq_ignore_ascii_case("origin") || k.eq_ignore_ascii_case("referer") {
            out_req.push_str(&format!("{k}: {}\r\n", rewrite_origin(v, proxy_port, target_port)));
        } else {
            out_req.push_str(&format!("{k}: {v}\r\n"));
        }
    }
    out_req.push_str("Accept-Encoding: identity\r\nConnection: close\r\n\r\n");
    upstream.write_all(out_req.as_bytes())?;

    if req_content_len > 0 {
        let mut body = vec![0u8; req_content_len];
        client_reader.read_exact(&mut body)?;
        upstream.write_all(&body)?;
    }
    upstream.flush()?;

    // Read upstream response head.
    let mut up_reader = BufReader::new(upstream);
    let (status_line, resp_headers) = match read_http_head(&mut up_reader) {
        Ok(h) => h,
        Err(e) => {
            upstream_error(cfg, client, &format!("Upstream response error: {e}"));
            return Ok(());
        }
    };

    let is_html = resp_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| is_html_content_type(v))
        .unwrap_or(false);

    let is_compressed = resp_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-encoding"))
        .map(|(_, v)| !v.trim().is_empty() && !v.trim().eq_ignore_ascii_case("identity"))
        .unwrap_or(false);

    let status = status_line.split_ascii_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok());
    let full_body = !method.eq_ignore_ascii_case("HEAD")
        && !matches!(status, None | Some(100..=199 | 204..=206 | 304))
        && !resp_headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-range"));
    let script_nonce = resp_headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("content-security-policy"))
        .find_map(|(_, v)| extract_script_nonce_csp(v));

    let redirect_token = if has_valid_query_token {
        Some(cfg.token.as_str())
    } else {
        None
    };

    let mut client_out = client;

    let transformed = if is_html && !is_compressed && full_body {
        match read_preview_html(&mut up_reader, &resp_headers) {
            Ok(body) => Some(inject_design_bridge(&body, &cfg.token, script_nonce.as_deref())),
            Err(message) => {
                upstream_error(cfg, client_out, message);
                return Ok(());
            }
        }
    } else {
        None
    };

    let mut head = format!("{status_line}\r\n");
    let mut saw_csp = false;
    for (k, v) in &resp_headers {
        if should_strip_response_header(k) || k.eq_ignore_ascii_case("connection")
            || (k.eq_ignore_ascii_case("set-cookie") && is_preview_cookie(v))
        {
            continue;
        }
        if transformed.is_some() && ["content-length", "transfer-encoding", "trailer", "etag", "content-md5", "digest", "accept-ranges"]
            .iter().any(|name| k.eq_ignore_ascii_case(name))
        {
            continue;
        }
        if k.eq_ignore_ascii_case("referrer-policy") || (is_html && k.eq_ignore_ascii_case("cache-control")) {
            continue;
        }
        if k.eq_ignore_ascii_case("content-security-policy") {
            saw_csp = true;
            head.push_str(&format!("{k}: {}\r\n", rewrite_frame_ancestors_csp(v)));
            continue;
        }
        if k.eq_ignore_ascii_case("content-security-policy-report-only") {
            head.push_str(&format!("{k}: {}\r\n", rewrite_frame_ancestors_csp(v)));
            continue;
        }
        if k.eq_ignore_ascii_case("location") {
            head.push_str(&format!(
                "{k}: {}\r\n",
                rewrite_location(v, &clean_target, target_port, proxy_port, redirect_token)
            ));
            continue;
        }
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if !saw_csp {
        head.push_str(&format!("Content-Security-Policy: {ALLOWED_FRAME_ANCESTORS}\r\n"));
    }
    if expire_legacy {
        head.push_str(&format!("Set-Cookie: {TOKEN_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax\r\n"));
    }
    let omit_referrer = resp_headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("referrer-policy") && v.to_ascii_lowercase().contains("no-referrer")
    });
    let policy = if omit_referrer { "no-referrer" } else { "same-origin" };
    head.push_str(&format!("Referrer-Policy: {policy}\r\n"));
    if is_html {
        head.push_str("Cache-Control: no-store\r\n");
    }
    if let Some(body) = &transformed {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("Connection: close\r\n\r\n");
    if cfg.stop.load(Ordering::Acquire) {
        return Ok(());
    }
    client_out.write_all(head.as_bytes())?;
    if let Some(body) = transformed {
        client_out.write_all(&body)?;
    } else {
        io::copy(&mut up_reader, &mut client_out)?;
    }
    client_out.flush()
}

/// Start (or reuse) the localhost-only authenticated preview proxy for `port`.
/// Returns `http://127.0.0.1:<proxy_port>/?__omher_token=<token>`.
#[tauri::command]
pub fn preview_proxy_start(
    port: u16,
    parent_origin: Option<String>,
    proxies: tauri::State<'_, Arc<PreviewProxies>>,
) -> Result<String, String> {
    if crate::remote_web::is_on() {
        return Err("preview_proxy_start is not available from a phone".into());
    }
    proxies.start(port, parent_origin)
}

/// Stop the localhost-only preview proxy for `port`.
#[tauri::command]
pub fn preview_proxy_stop(
    port: u16,
    proxies: tauri::State<'_, Arc<PreviewProxies>>,
) -> Result<(), String> {
    if crate::remote_web::is_on() {
        return Err("preview_proxy_stop is not available from a phone".into());
    }
    validate_local_port(port)?;
    proxies.stop(port);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn parse_proxy_url(url: &str) -> (u16, String) {
        let rest = url.strip_prefix("http://127.0.0.1:").expect("loopback proxy url");
        let (port_s, qs) = rest.split_once("/?").expect("proxy query token");
        let port: u16 = port_s.parse().unwrap();
        let token = qs
            .strip_prefix(&format!("{TOKEN_QUERY_KEY}="))
            .expect("token query param")
            .to_string();
        assert_eq!(token.len(), 32);
        (port, token)
    }

    fn http_raw(port: u16, raw_req: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(raw_req.as_bytes()).unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    }

    fn http_get(port: u16, path: &str, extra_headers: &str) -> String {
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{extra_headers}Connection: close\r\n\r\n"
        );
        http_raw(port, &req)
    }

    #[test]
    fn validates_loopback_ports_hosts_and_parent_origins_strictly() {
        assert!(validate_local_port(0).is_err());
        assert_eq!(validate_local_port(1), Ok(1));
        assert_eq!(validate_local_port(3000), Ok(3000));
        assert_eq!(validate_local_port(65535), Ok(65535));

        for ok in ["127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]"] {
            assert!(validate_local_host(ok).is_ok(), "expected loopback ok: {ok}");
        }
        for bad in [
            "",
            "0.0.0.0",
            "192.168.1.10",
            "10.0.0.1",
            "example.com",
            "localhost.evil.com",
            "127.0.0.1.evil.com",
            "127.0.0.2",
            "http://localhost",
        ] {
            assert!(validate_local_host(bad).is_err(), "expected non-loopback rejected: {bad}");
        }

        for ok_origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://localhost:5207",
            "http://127.0.0.1:5207",
            "http://[::1]:5207",
            "http://localhost",
        ] {
            assert_eq!(
                validate_parent_origin(ok_origin).unwrap(),
                ok_origin,
                "expected parent origin ok: {ok_origin}"
            );
        }
        for bad_origin in [
            "",
            "null",
            "https://evil.com",
            "http://evil.com:3000",
            "http://localhost.evil.com:5207",
            "http://localhost:5207/path",
            "http://user@localhost:5207",
            "http://localhost:0",
            "javascript:alert(1)",
            "tauri://evil.com",
        ] {
            assert!(
                validate_parent_origin(bad_origin).is_err(),
                "expected parent origin rejected: {bad_origin}"
            );
        }
    }

    #[test]
    fn injects_external_bridge_script_with_optional_nonce_and_is_idempotent() {
        let tok = "deadbeef0123456789abcdef01234567";
        let html = b"<!doctype html><html><body><h1>Hi</h1></body></html>";
        let out = String::from_utf8(inject_design_bridge(html, tok, None)).unwrap();
        let script_idx = out.find(BRIDGE_MARKER).expect("bridge script missing");
        let body_idx = out.find("</body>").expect("closing body missing");
        assert!(script_idx < body_idx);
        assert!(out.contains(&format!(r#"src="/__omher_design_bridge_{tok}.js""#)));
        assert!(!out.contains("window.__omherDesignBridge"));

        // With CSP nonce attached
        let out_nonce = String::from_utf8(inject_design_bridge(html, tok, Some("abc123=="))).unwrap();
        assert!(out_nonce.contains(r#"nonce="abc123==""#));
        assert!(out_nonce.contains(&format!(r#"src="/__omher_design_bridge_{tok}.js""#)));

        // Case-insensitive </BODY>
        let upper = b"<HTML><BODY><p>Test</p></BODY></HTML>";
        let out_upper = String::from_utf8(inject_design_bridge(upper, tok, None)).unwrap();
        assert!(out_upper.find(BRIDGE_MARKER).unwrap() < out_upper.find("</BODY>").unwrap());

        // Fallback when </body> is missing
        let no_body = b"<html><div>Hi</div></html>";
        let out_no_body = String::from_utf8(inject_design_bridge(no_body, tok, None)).unwrap();
        assert!(out_no_body.find(BRIDGE_MARKER).unwrap() < out_no_body.find("</html>").unwrap());

        // Plain fragment appends cleanly
        let frag = b"<div>fragment</div>";
        let out_frag = String::from_utf8(inject_design_bridge(frag, tok, None)).unwrap();
        assert!(out_frag.starts_with("<div>fragment</div>"));
        assert!(out_frag.contains(BRIDGE_MARKER));

        // Idempotent: second call does not inject twice
        let twice = String::from_utf8(inject_design_bridge(out.as_bytes(), tok, None)).unwrap();
        assert_eq!(twice.matches(BRIDGE_MARKER).count(), 1);
    }

    #[test]
    fn detects_html_vs_non_html_content_types() {
        assert!(is_html_content_type("text/html"));
        assert!(is_html_content_type("text/html; charset=utf-8"));
        assert!(is_html_content_type("TEXT/HTML; charset=UTF-8"));
        assert!(is_html_content_type("application/xhtml+xml"));

        assert!(!is_html_content_type("application/json"));
        assert!(!is_html_content_type("application/javascript; charset=utf-8"));
        assert!(!is_html_content_type("text/css"));
        assert!(!is_html_content_type("image/png"));
        assert!(!is_html_content_type("text/plain"));
    }

    #[test]
    fn rewrites_csp_frame_ancestors_and_extracts_script_nonce() {
        assert!(should_strip_response_header("X-Frame-Options"));
        assert!(should_strip_response_header("x-frame-options"));
        assert!(!should_strip_response_header("Content-Type"));

        assert_eq!(
            rewrite_frame_ancestors_csp("frame-ancestors 'none'"),
            ALLOWED_FRAME_ANCESTORS
        );
        assert_eq!(
            rewrite_frame_ancestors_csp("default-src 'self'; frame-ancestors 'none'; img-src *"),
            format!("default-src 'self'; img-src *; {ALLOWED_FRAME_ANCESTORS}")
        );
        assert_eq!(
            rewrite_frame_ancestors_csp("default-src 'self'"),
            format!("default-src 'self'; {ALLOWED_FRAME_ANCESTORS}")
        );

        assert_eq!(
            extract_script_nonce_csp("default-src 'self'; script-src 'self' 'nonce-rAnd0m+Val=='"),
            Some("rAnd0m+Val==".to_string())
        );
        assert_eq!(
            extract_script_nonce_csp("default-src 'nonce-fallback123'"),
            Some("fallback123".to_string())
        );
        // Rejects unsafe quote-breaking nonce values
        assert_eq!(
            extract_script_nonce_csp("script-src 'nonce-bad\"quote'"),
            None
        );
    }

    #[test]
    fn csp_ignores_non_ascii_sources_and_prefers_element_nonces() {
        assert_eq!(
            extract_script_nonce_csp("script-src https://한국.example 'nonce-other'; script-src-elem 'nonce-elements'"),
            Some("elements".to_string())
        );
        assert_eq!(extract_script_nonce_csp("default-src 'nonce-default'; script-src 'self'"), None);
        assert_eq!(extract_script_nonce_csp("script-src https:한글 'nonce-safe'"), Some("safe".into()));
    }

    #[test]
    fn chunk_boundaries_and_last_chunk_must_be_complete() {
        for raw in ["", "1\r\na", "1\r\na\r\n", "0\r\n", "1\r\na0\r\n\r\n", "0\r\nA: 1\r\n", "0\r\n\r\nnext"] {
            assert!(decode_chunked(raw.as_bytes()).is_err(), "{raw:?}");
        }
        assert_eq!(decode_chunked(b"2;a=b\r\nok\r\n0\r\nA: 1\r\n\r\n").unwrap(), b"ok");
    }

    #[test]
    fn failed_replacement_preserves_old_proxy_and_a_successful_one_closes_it() {
        let target = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = target.local_addr().unwrap().port();
        let proxies = PreviewProxies::default();
        let prior = proxies.start(port, None).unwrap();
        let (before, token) = parse_proxy_url(&prior);
        let registry = Arc::clone(&proxies.active.lock().unwrap()[&port].tunnels);
        let other = Some("https://tauri.localhost".to_owned());
        let failed = proxies.start_with(port, other.clone(), || Err(io::Error::from(io::ErrorKind::AddrNotAvailable)));
        assert!(failed.is_err());
        assert_eq!(proxies.start(port, None).unwrap(), prior);
        assert!(http_get(before, &bridge_script_path(&token), "").starts_with("HTTP/1.1 200 "));
        let after = proxies.start(port, other).unwrap();
        assert_ne!(after, prior);
        assert!(registry.active.lock().unwrap().is_none());
        let socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
        assert!(registry.register(&socket).is_err());
        proxies.stop_all();
        assert!(proxies.active.lock().unwrap().is_empty());
    }

    #[test]
    fn preview_respects_bodyless_responses_and_passes_through_encoded_html() {
        for (method, status, headers, body) in [
            ("HEAD", "200 OK", "Content-Length: 21\r\n", ""),
            ("GET", "304 Not Modified", "Content-Length: 21\r\n", ""),
            ("GET", "206 Partial Content", "Content-Range: bytes 0-3/7\r\nContent-Length: 4\r\n", "part"),
            ("GET", "200 OK", "Content-Encoding: gzip\r\nContent-Length: 4\r\n", "data"),
        ] {
            let raw = preview_response(method, status, headers, body.as_bytes());
            let (head, received) = raw.split_once("\r\n\r\n").unwrap();
            assert!(head.starts_with(&format!("HTTP/1.1 {status}")));
            assert_eq!(received, body);
        }
    }

    fn preview_reply(headers: &str, body: &[u8]) -> String {
        preview_response("GET", "200 OK", headers, body)
    }

    fn preview_response(method: &str, status: &str, headers: &str, body: &[u8]) -> String {
        let head = format!("HTTP/1.1 {status}\r\nContent-Type: text/html\r\n{headers}\r\n");
        preview_from_server(method, head.as_bytes(), body)
    }

    fn preview_from_server(method: &str, head: &[u8], body: &[u8]) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let target = listener.local_addr().unwrap().port();
        let proxies = PreviewProxies::default();
        let (port, token) = parse_proxy_url(&proxies.start(target, None).unwrap());
        let reply = thread::scope(|scope| {
            let client = scope.spawn(|| http_raw(port, &format!(
                "{method} /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: localhost:{port}\r\nReferer: http://localhost:{port}/?{TOKEN_QUERY_KEY}={token}\r\n\r\n"
            )));
            let (mut socket, _) = listener.accept().unwrap();
            let (line, headers_in) = read_http_head(&mut BufReader::new(&socket)).unwrap();
            assert!(!line.contains(&token));
            assert!(headers_in.iter().all(|(_, v)| !v.contains(&token)));
            socket.write_all(head).unwrap();
            let _ = socket.write_all(body);
            drop(socket);
            client.join().unwrap()
        });
        proxies.stop_all();
        reply
    }

    #[test]
    fn an_interrupted_response_head_never_opens_a_successful_page() {
        for prefix in ["", "HTTP/1.1 200 OK", "HTTP/1.1 200 OK\r\n\r", "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"] {
            let reply = preview_from_server("GET", prefix.as_bytes(), b"");
            assert!(reply.starts_with("HTTP/1.1 502 "), "{:?}", reply.lines().next());
            assert!(!reply.contains(BRIDGE_MARKER));
        }
    }

    #[test]
    fn incomplete_html_is_never_transformed_into_a_success() {
        for (headers, body) in [
            ("Content-Length: 42\r\n", "partial"),
            ("Transfer-Encoding: chunked\r\n", "2\r\nok\r\n"),
        ] {
            let result = preview_reply(headers, body.as_bytes());
            assert!(result.starts_with("HTTP/1.1 502 "), "{}", result.lines().next().unwrap_or_default());
            assert!(!result.contains(BRIDGE_MARKER));
        }
        let large = preview_reply("", &vec![b'a'; MAX_HTML_BYTES + 2]);
        assert!(large.starts_with("HTTP/1.1 502 "));
        let complete = preview_reply("Transfer-Encoding: chunked\r\n", b"2\r\nok\r\n0\r\n\r\n");
        assert!(complete.starts_with("HTTP/1.1 200 ") && complete.contains(BRIDGE_MARKER));
    }

    #[test]
    fn proxy_credentials_stay_out_of_rewritten_referers() {
        let referer = format!("http://127.0.0.1:3100/page?a=1&{TOKEN_QUERY_KEY}=session&b=2");
        assert_eq!(rewrite_origin(&referer, 3100, 4100), "http://localhost:4100/page?a=1&b=2");
    }

    #[test]
    fn stopping_preview_immediately_closes_an_unfinished_http_response() {
        assert_stopped_before_reply(&[b""]);
    }

    #[test]
    fn stopping_preview_while_buffering_html_sends_no_gateway_error() {
        let partial = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 42\r\n\r\n<html>";
        assert_stopped_before_reply(&[partial, b"", partial, b"HTTP/1.1 200 OK\r\n", b"", partial]);
    }

    fn assert_stopped_before_reply(prefixes: &[&[u8]]) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let target = listener.local_addr().unwrap().port();
        let proxies = PreviewProxies::default();
        let (port, token) = parse_proxy_url(&proxies.start(target, None).unwrap());
        let mut endpoints = Vec::new();
        for prefix in prefixes {
            let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(client, "GET /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n").unwrap();
            let (mut socket, _) = listener.accept().unwrap();
            read_http_head(&mut BufReader::new(&socket)).unwrap();
            socket.write_all(prefix).unwrap();
            endpoints.extend([("browser", client), ("server", socket)]);
        }
        proxies.stop(target);
        for (side, mut stream) in endpoints {
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let result = stream.read(&mut [0]);
            assert!(matches!(result, Ok(0)) || matches!(result, Err(ref e) if e.kind() == io::ErrorKind::ConnectionReset), "{side}: {result:?}");
        }
    }

    #[test]
    fn decodes_chunked_http_bodies() {
        let raw = b"5\r\nHello\r\n7\r\n, world\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(raw).unwrap(), b"Hello, world");
        // Overflowing chunk length must return an Err instead of wrapping/panicking.
        assert!(decode_chunked(b"ffffffffffffffff\r\nhello").is_err());
    }

    #[test]
    fn read_http_head_bounds_oversized_line_without_newline() {
        let huge = vec![b'A'; MAX_HEADER_BYTES + 1024];
        let mut reader = BufReader::new(&huge[..]);
        let err = read_http_head(&mut reader).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn only_a_redirect_that_stays_on_this_proxy_gets_the_preview_grant() {
        let local = |v| rewrite_location(v, "/app/start", 3100, 4100, Some("fixture"));
        assert_eq!(local("next?q=1#part"), "http://127.0.0.1:4100/app/next?q=1&__omher_token=fixture#part");
        assert_eq!(local("http://localhost:3100/view"), "http://127.0.0.1:4100/view?__omher_token=fixture");
        assert_eq!(local("/page"), "http://127.0.0.1:4100/page?__omher_token=fixture");
        for other in ["https://other.invalid/", "//other.invalid/", r"/\other.invalid/", "http://localhost:3110/"] {
            assert_eq!(local(other), other);
        }
        assert_eq!(rewrite_location("next", "/app/start", 3100, 4100, None), "http://127.0.0.1:4100/app/next");
    }

    #[test]
    fn an_ipv6_literal_parent_reports_the_frame_policy_limit_before_binding() {
        let proxies = PreviewProxies::default();
        let err = proxies.start_with(3100, Some("http://[::1]:5207".into()), || panic!("unexpected bind")).unwrap_err();
        assert!(err.contains("localhost or 127.0.0.1"));
    }

    #[test]
    fn only_legacy_preview_grants_are_removed_from_upstream_cookies() {
        let headers = vec![
            ("Cookie".to_string(), format!("a=1; {TOKEN_COOKIE_NAME}=first; b=value=tail")),
            ("cookie".to_string(), format!("{TOKEN_COOKIE_NAME} = second; c=2")),
        ];
        assert_eq!(upstream_cookie(&headers), (Some("a=1; b=value=tail; c=2".into()), true));
        assert_eq!(upstream_cookie(&[]), (None, false));
    }

    #[test]
    fn rejects_cross_site_requests_even_with_matching_legacy_cookie() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let proxies = PreviewProxies::default();
        let url = proxies.start(upstream_port, Some("tauri://localhost".into())).unwrap();
        let (proxy_port, token) = parse_proxy_url(&url);

        let cross_site = http_get(
            proxy_port,
            "/",
            &format!("Cookie: {TOKEN_COOKIE_NAME}={token}\r\nSec-Fetch-Site: cross-site\r\n"),
        );
        assert!(cross_site.starts_with("HTTP/1.1 403 Forbidden"), "got: {cross_site}");

        let evil_origin = http_get(
            proxy_port,
            "/",
            &format!("Cookie: {TOKEN_COOKIE_NAME}={token}\r\nOrigin: https://evil.example\r\n"),
        );
        assert!(evil_origin.starts_with("HTTP/1.1 403 Forbidden"), "got: {evil_origin}");

        proxies.stop(upstream_port);
    }

    #[test]
    fn refuses_bridge_port_and_self_proxy_port() {
        let proxies = PreviewProxies::with_forbidden_check(|p| p == 51234);
        assert!(proxies.start(51234, None).is_err());

        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let url = proxies.start(upstream_port, Some("http://localhost:5207".into())).unwrap();
        let (proxy_port, _) = parse_proxy_url(&url);

        // Cannot proxy the proxy's own port
        assert!(proxies.start(proxy_port, None).is_err());
        proxies.stop_all();
    }

    #[test]
    fn enforces_host_token_content_length_and_chunked_request_hardening() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let proxies = PreviewProxies::default();
        let url = proxies.start(upstream_port, Some("tauri://localhost".into())).unwrap();
        let (proxy_port, token) = parse_proxy_url(&url);

        // Missing Host -> 400
        let missing_host = http_raw(proxy_port, &format!("GET /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nConnection: close\r\n\r\n"));
        assert!(missing_host.starts_with("HTTP/1.1 400 Bad Request"), "got: {missing_host}");

        // Duplicate Host -> 400
        let dup_host = http_raw(
            proxy_port,
            &format!("GET /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nHost: localhost:{proxy_port}\r\nConnection: close\r\n\r\n"),
        );
        assert!(dup_host.starts_with("HTTP/1.1 400 Bad Request"), "got: {dup_host}");

        // Non-loopback Host -> 403
        let bad_host = http_raw(
            proxy_port,
            &format!("GET /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: evil.com\r\nConnection: close\r\n\r\n"),
        );
        assert!(bad_host.starts_with("HTTP/1.1 403 Forbidden"), "got: {bad_host}");

        // Missing token -> 403
        let no_token = http_get(proxy_port, "/", "");
        assert!(no_token.starts_with("HTTP/1.1 403 Forbidden"), "got: {no_token}");

        // Wrong token -> 403
        let bad_token = http_get(proxy_port, &format!("/?{TOKEN_QUERY_KEY}=wrong"), "");
        assert!(bad_token.starts_with("HTTP/1.1 403 Forbidden"), "got: {bad_token}");

        // Oversized Content-Length -> 413 Payload Too Large (never truncated)
        let too_large = http_raw(
            proxy_port,
            &format!(
                "POST /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                MAX_REQ_BODY_BYTES + 1
            ),
        );
        assert!(too_large.starts_with("HTTP/1.1 413 Payload Too Large"), "got: {too_large}");

        // Duplicate Content-Length -> 400
        let dup_cl = http_raw(
            proxy_port,
            &format!(
                "POST /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nContent-Length: 4\r\nContent-Length: 5\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(dup_cl.starts_with("HTTP/1.1 400 Bad Request"), "got: {dup_cl}");

        // Transfer-Encoding: chunked request -> 411 Length Required
        let chunked_req = http_raw(
            proxy_port,
            &format!(
                "POST /?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n"
            ),
        );
        assert!(chunked_req.starts_with("HTTP/1.1 411 Length Required"), "got: {chunked_req}");

        proxies.stop(upstream_port);
    }

    #[test]
    fn proxies_authenticated_html_external_bridge_csp_nonce_and_passthrough() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();

        let server_thread = thread::spawn(move || {
            for _ in 0..2 {
                let (mut s, _) = upstream.accept().unwrap();
                let mut reader = BufReader::new(s.try_clone().unwrap());
                let mut req_line = String::new();
                reader.read_line(&mut req_line).unwrap();
                // Verify internal token query param was stripped before reaching upstream!
                assert!(!req_line.contains(TOKEN_QUERY_KEY), "token leaked to upstream: {req_line}");
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    assert!(!line.contains(TOKEN_COOKIE_NAME), "cookie token leaked to upstream: {line}");
                    if line == "\r\n" || line == "\n" || line.is_empty() {
                        break;
                    }
                }
                if req_line.starts_with("GET /api/data ") {
                    let body = r#"{"ok":true,"html":"</body>"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    s.write_all(resp.as_bytes()).unwrap();
                } else {
                    let body = "<!doctype html><html><body><main id=\"app\">Hello</main></body></html>";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nX-Frame-Options: DENY\r\nContent-Security-Policy: default-src 'self'; script-src 'self' 'nonce-testNonce123'; frame-ancestors 'none'\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    s.write_all(resp.as_bytes()).unwrap();
                }
            }
        });

        let proxies = PreviewProxies::default();
        let url = proxies.start(upstream_port, Some("tauri://localhost".into())).unwrap();
        // Idempotent reuse of the same proxy port + token for the same parent origin.
        assert_eq!(proxies.start(upstream_port, Some("tauri://localhost".into())).unwrap(), url);

        let (proxy_port, token) = parse_proxy_url(&url);

        // 1. Authenticated HTML request: external script injected with nonce, frame-ancestors restricted, no cookie.
        let html_resp = http_get(proxy_port, &format!("/?{TOKEN_QUERY_KEY}={token}"), "");
        let (head, body) = html_resp.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 200 OK"));
        assert!(!head.to_ascii_lowercase().contains("x-frame-options"));
        assert!(head.contains(ALLOWED_FRAME_ANCESTORS));
        assert!(!head.contains("frame-ancestors 'none'"));
        assert!(!head.to_ascii_lowercase().contains("set-cookie:"));
        assert!(!head.contains(&token));
        assert!(body.contains(&format!(r#"<script {BRIDGE_MARKER}="1" nonce="testNonce123" src="/__omher_design_bridge_{token}.js"></script>"#)));
        assert!(body.contains("<main id=\"app\">Hello</main>"));

        // 2. Served external bridge JS validates parent origin and never posts to "*".
        let js_resp = http_get(proxy_port, &bridge_script_path(&token), "");
        let (js_head, js_body) = js_resp.split_once("\r\n\r\n").unwrap();
        assert!(js_head.starts_with("HTTP/1.1 200 OK"));
        assert!(js_head.contains("Content-Type: application/javascript; charset=utf-8"));
        assert!(js_body.contains(r#"var PARENT_ORIGIN="tauri://localhost";"#));
        assert!(js_body.contains("e.source!==window.parent"));
        assert!(js_body.contains("e.origin!==PARENT_ORIGIN"));
        assert!(!js_body.contains(r#","*")"#));

        // 3. Even a matching legacy cookie is insufficient without same-origin evidence.
        let denied = http_get(proxy_port, "/data.json", &format!("Cookie: {TOKEN_COOKIE_NAME}={token}\r\n"));
        assert!(denied.starts_with("HTTP/1.1 403 Forbidden"));
        let json_resp = http_get(
            proxy_port,
            "/api/data",
            &format!("Cookie: {TOKEN_COOKIE_NAME}={token}\r\nSec-Fetch-Site: same-origin\r\n"),
        );
        let (jhead, jbody) = json_resp.split_once("\r\n\r\n").unwrap();
        assert!(jhead.contains("application/json"));
        assert!(jhead.contains(&format!("Set-Cookie: {TOKEN_COOKIE_NAME}=; Path=/; Max-Age=0;")));
        assert!(!jhead.contains(&token));
        assert_eq!(jbody, r#"{"ok":true,"html":"</body>"}"#);
        assert!(!jbody.contains(BRIDGE_MARKER));

        proxies.stop(upstream_port);
        server_thread.join().unwrap();
    }

    #[test]
    fn upgrade_tunnel_propagates_half_close_and_unblocks_immediately_on_stop() {
        // Part A: half-close propagation (no deadlock when client shuts down write first).
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let (hold_tx, hold_rx) = mpsc::channel::<()>();

        let server_thread = thread::spawn(move || {
            // Conn 1: Upgrade echo that reads until EOF, writes reply, and closes.
            {
                let (mut s1, _) = upstream.accept().unwrap();
                let mut r1 = BufReader::new(s1.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    r1.read_line(&mut line).unwrap();
                    assert!(!line.contains(TOKEN_QUERY_KEY));
                    if line == "\r\n" || line == "\n" || line.is_empty() {
                        break;
                    }
                }
                s1.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                    .unwrap();
                let mut payload = Vec::new();
                r1.read_to_end(&mut payload).unwrap();
                assert_eq!(payload, b"ping");
                s1.write_all(b"pong").unwrap();
                let _ = s1.shutdown(Shutdown::Write);
            }

            // Conn 2: Idle long-lived upgrade tunnel that stays open until proxy stops.
            let (mut s2, _) = upstream.accept().unwrap();
            let mut r2 = BufReader::new(s2.try_clone().unwrap());
            loop {
                let mut line = String::new();
                r2.read_line(&mut line).unwrap();
                if line == "\r\n" || line == "\n" || line.is_empty() {
                    break;
                }
            }
            s2.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
                .unwrap();
            let _ = hold_tx.send(());
            // Block reading until proxy stop shuts down the tunnel.
            let mut sink = [0u8; 64];
            let _ = r2.read(&mut sink);
        });

        let proxies = PreviewProxies::default();
        let url = proxies.start(upstream_port, Some("http://localhost:5207".into())).unwrap();
        let (proxy_port, token) = parse_proxy_url(&url);

        // Conn 1: send Upgrade + "ping", half-close write, expect 101 + "pong" promptly.
        let mut c1 = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        c1.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        c1.write_all(
            format!(
                "GET /ws?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nReferer: http://127.0.0.1:{proxy_port}/?{TOKEN_QUERY_KEY}={token}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nping"
            )
            .as_bytes(),
        )
        .unwrap();
        c1.shutdown(Shutdown::Write).unwrap();
        let mut out1 = String::new();
        let r_err = c1.read_to_string(&mut out1);
        assert!(r_err.is_ok(), "read_to_string failed: {r_err:?}, partial out1={out1:?}");
        assert!(out1.starts_with("HTTP/1.1 101 Switching Protocols"));
        assert!(out1.ends_with("pong"), "unexpected half-close response: {out1:?}");

        // Conn 2: open idle upgrade tunnel, then call `proxies.stop()` and verify read unblocks immediately.
        let mut c2 = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        c2.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        c2.write_all(
            format!(
                "GET /hmr?{TOKEN_QUERY_KEY}={token} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
            )
            .as_bytes(),
        )
        .unwrap();
        hold_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let mut head_buf = [0u8; 256];
        let n = c2.read(&mut head_buf).unwrap();
        assert!(String::from_utf8_lossy(&head_buf[..n]).starts_with("HTTP/1.1 101"));

        proxies.stop(upstream_port);

        // Client read must see EOF / error immediately after stop (not hang).
        let mut tail = [0u8; 16];
        let res = c2.read(&mut tail);
        assert!(matches!(res, Ok(0) | Err(_)), "expected closed tunnel after stop, got {res:?}");

        server_thread.join().unwrap();
    }
}
