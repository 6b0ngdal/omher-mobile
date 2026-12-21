//! Remote web mode: this app runs on a server and its page runs in phone browsers instead of this window.
//!
//! With `OMHER_REMOTE_RELAY` set to the relay's loopback address and host token
//! (`ws://127.0.0.1:<port>/relay?token=<host token>`, from `remote/server.mjs`), the main window loads
//! an empty page (`remote-host.html`) instead of omher's, and its initialization script adds `remote/host.js`, which
//! runs every Tauri call a phone sends through this webview. Unset, nothing here changes the window.
//! The boundary rule for remote web mode is in docs/OMHER-BOUNDARY.md (rule 88).

use tauri::utils::config::{WebviewUrl, WindowConfig};
use tauri::{Runtime, WebviewWindowBuilder};

const ENV: &str = "OMHER_REMOTE_RELAY";
const HOST_PAGE: &str = "remote-host.html";
const WIRE_JS: &str = include_str!("../../remote/wire.js");
const HOST_JS: &str = include_str!("../../remote/host.js");

/// The relay address `value` names, when it is one this mode accepts: a `ws://` address on 127.0.0.1 that carries
/// a token. The server's webview joins only a relay on this machine; anything else is refused, not tried.
fn relay_of(value: Option<&str>) -> Result<Option<String>, String> {
    let Some(v) = value.map(str::trim).filter(|v| !v.is_empty()) else { return Ok(None) };
    let rest = v.strip_prefix("ws://127.0.0.1:").ok_or_else(|| format!("{ENV} must start with ws://127.0.0.1:"))?;
    let port_end = rest.find('/').unwrap_or(rest.len());
    if rest[..port_end].parse::<u16>().is_err() {
        return Err(format!("{ENV} has no valid port"));
    }
    if !rest[port_end..].contains("token=") {
        return Err(format!("{ENV} carries no token"));
    }
    Ok(Some(v.to_string()))
}

/// The relay address from the environment, once per process. A malformed value is reported and leaves the mode off.
fn relay() -> Option<&'static str> {
    static RELAY: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    RELAY
        .get_or_init(|| match relay_of(std::env::var(ENV).ok().as_deref()) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("omher: remote web mode is off: {e}");
                None
            }
        })
        .as_deref()
}

/// The initialization script for the server's webview: the relay address, then wire.js and host.js.
fn host_script_for(relay: &str) -> String {
    // serde_json escapes the address as a JS string literal, so nothing in it can end the statement.
    let relay = serde_json::to_string(relay).expect("a string serializes");
    format!("window.__OMHER_RELAY__={relay};\n{WIRE_JS}\n{HOST_JS}")
}

/// Whether remote web mode is active for this process (`OMHER_REMOTE_RELAY` is valid).
pub fn is_on() -> bool {
    relay().is_some()
}

// Local row numbers start at one in every browser. These keys partition files for
// the same authenticated operator. The prefix is not an authentication credential.
pub fn storage_scope(value: &str) -> bool {
    value.strip_prefix('w').is_some_and(random_id)
}

fn random_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn storage_key(value: &str) -> Option<(&str, &str)> {
    let (scope, key) = value.split_once('-')?;
    storage_scope(scope).then_some((scope, key))
}

pub fn row_key(key: &str) -> bool {
    key.strip_prefix('r').is_some_and(crate::term_link::is_link_id)
}

pub fn panel_file_key(key: &str) -> bool {
    key.strip_prefix('p').is_some_and(random_id)
}

/// Check again at the Rust command boundary. An old tab cannot mutate desktop
/// records by sending an unqualified key to the new host.
pub fn check_storage_mode(key: &str) -> Result<(), String> {
    if is_on() == storage_key(key).is_some() {
        Ok(())
    } else {
        Err("terminal storage changed, reload this page".into())
    }
}

/// The main window's config, pointed at the empty host page in remote web mode.
pub fn main_conf(mut conf: WindowConfig) -> WindowConfig {
    if relay().is_some() {
        conf.url = WebviewUrl::App(HOST_PAGE.into());
    }
    conf
}

/// `b` with the host script added in remote web mode, and unchanged otherwise.
pub fn host_script<'a, R: Runtime, M: tauri::Manager<R>>(b: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    match relay() {
        Some(r) => b.initialization_script(host_script_for(r)),
        None => b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_storage_names_are_single_components_from_one_browser() {
        let owner = "w0123456789abcdef0123456789abcdef";
        assert!(storage_scope(owner));
        assert!(row_key("rabcdefgh23"));
        assert!(panel_file_key("p0123456789abcdef0123456789abcdef"));
        for bad in ["", "w", "w0123456789abcdef0123456789abcde/", "w0123456789abcdef0123456789abcdeA"] {
            assert!(!storage_scope(bad));
        }
        for bad in ["rabcdefgh2/", "rabcdefgh21", "s1", "rabcdefgh23/..", "p.", "p123"] {
            assert!(!row_key(bad) && !panel_file_key(bad));
        }
    }

    #[test]
    fn takes_only_a_tokened_relay_on_this_machine() {
        assert_eq!(relay_of(None), Ok(None));
        assert_eq!(relay_of(Some("  ")), Ok(None));
        assert_eq!(
            relay_of(Some("ws://127.0.0.1:8797/relay?token=abc")),
            Ok(Some("ws://127.0.0.1:8797/relay?token=abc".into()))
        );
        for bad in [
            "wss://omher.example/relay?token=abc",
            "ws://localhost:8797/relay?token=abc",
            "ws://10.0.0.2:8797/relay?token=abc",
            "ws://127.0.0.1.evil.example:8797/relay?token=abc",
            "ws://127.0.0.1:port/relay?token=abc",
            "ws://127.0.0.1:8797/relay",
        ] {
            assert!(relay_of(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_script_sets_the_relay_as_a_string_literal_before_wire_and_host() {
        let s = host_script_for("ws://127.0.0.1:1/relay?token=a\"b</script>");
        assert!(s.starts_with("window.__OMHER_RELAY__=\"ws://127.0.0.1:1/relay?token=a\\\"b</script>\";\n"));
        let wire = s.find("const OmherWire").expect("wire.js");
        let host = s.find("window.__OMHER_RELAY_HOST__").expect("host.js");
        assert!(wire < host, "wire.js defines what host.js uses");
    }

    #[test]
    fn the_host_page_is_built_with_the_app() {
        let page = include_str!("../../public/remote-host.html");
        assert!(page.contains("<!doctype html>"), "an empty page, not omher's");
        assert!(!page.contains("src/main.tsx"), "omher's page must not run on the server in remote web mode");
    }

    #[test]
    fn make_main_points_both_ways_of_making_the_window_at_remote_web_mode() {
        let state = include_str!("window_state.rs").replace("\r\n", "\n");
        let make_main = &state[state.find("pub fn make_main<R: Runtime>").unwrap()..];
        let make_main = &make_main[..make_main.find("\n}\n").unwrap()];
        assert!(make_main.contains("let conf = crate::remote_web::main_conf("), "the window loads the host page");
        assert_eq!(
            make_main.matches(".initialization_script(crate::run_mark::page_script()))").count(),
            2,
            "both ways the window is made add the host script after run_mark's"
        );
    }
}
