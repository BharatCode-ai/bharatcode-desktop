//! Native BharatCode preferences. A fresh, local capability authorizes only
//! these operations; the Rust window never receives a cloud credential.
use crate::{host::SettingsHost, list, setting};
use opencode_ui::palette::Pal;
use rune::{El, col, row};
use serde_json::{Value, json};
#[path = "bc_control.rs"]
mod control;
use std::sync::{
    Mutex, PoisonError,
    atomic::{AtomicU64, Ordering},
};

static STATE: Mutex<Option<Value>> = Mutex::new(None);
static BUSY: Mutex<Option<String>> = Mutex::new(None);
static REV: AtomicU64 = AtomicU64::new(0);

/// The same bracket-and-diamond mark as the existing desktop client.
pub fn mark(p: &Pal, width: f32) -> El {
    const MARK: rune::Icon = rune::Icon {
        name: "bharatcode",
        view: 512.0,
        body: r#"<g fill="none" stroke="currentColor" stroke-width="54" stroke-linecap="square"><path d="M194 142 84 256l110 114"/><path d="m318 142 110 114-110 114"/></g><path fill="currentColor" d="m256 221 35 35-35 35-35-35z"/>"#,
    };
    let size = (width * 0.055).clamp(21.0, 38.0);
    let orange = rune::Color {
        r: 1.0,
        g: rune::color::srgb_decode(107. / 255.),
        b: rune::color::srgb_decode(53. / 255.),
        a: 1.0,
    };
    row()
        .key("bc-welcome")
        .w_full()
        .h(size * 3.2)
        .center()
        .gap(size * 0.22)
        .child(rune::icon(&MARK, size * 1.55).color(orange))
        .child(
            rune::text("BharatCode")
                .font(rune::TextStyle::new(size, 670.0).tracking(-0.6))
                .color(p.text),
        )
}

pub fn revision() -> u64 {
    REV.load(Ordering::Acquire)
}

fn local(action: &Value) -> Option<Value> {
    let (200, text) = control::post(
        "preferences",
        "application/json",
        &serde_json::to_vec(action).ok()?,
    )?
    else {
        return None;
    };
    serde_json::from_str(&text).ok()
}

fn request(wake: Option<rune::Waker>, action: Value, note: &str) {
    let mut busy = BUSY.lock().unwrap_or_else(PoisonError::into_inner);
    if busy.is_some() {
        return;
    }
    *busy = Some(note.to_owned());
    drop(busy);
    REV.fetch_add(1, Ordering::Release);
    let started = std::thread::Builder::new()
        .name("bharatcode-settings".into())
        .spawn(move || {
            let response = local(&action).unwrap_or_else(
                || json!({"notice":"Account settings are unavailable. Reopen the preview."}),
            );
            *STATE.lock().unwrap_or_else(PoisonError::into_inner) = Some(response);
            *BUSY.lock().unwrap_or_else(PoisonError::into_inner) = None;
            REV.fetch_add(1, Ordering::Release);
            if let Some(wake) = wake {
                wake();
            }
        });
    if started.is_err() {
        *BUSY.lock().unwrap_or_else(PoisonError::into_inner) = None;
        *STATE.lock().unwrap_or_else(PoisonError::into_inner) =
            Some(json!({"notice":"Could not start account settings."}));
        REV.fetch_add(1, Ordering::Release);
    }
}

fn button<H: SettingsHost + 'static>(p: &Pal, action: &str, label: &str, busy: bool) -> El {
    let key = format!("bc-{action}");
    let body = json!({"action":action});
    let note = match action {
        "switch" | "login" => "Complete sign-in in your browser…",
        "browse" => "Preparing the browser extension…",
        _ => "Updating…",
    };
    super::ghost_button::<H>(p, &key, label, None, false, !busy, move |host, _| {
        request(host.waker(), body.clone(), note);
    })
}

pub(super) fn card<H: SettingsHost + 'static>(host: &H, p: &Pal) -> El {
    let state = STATE.lock().unwrap_or_else(PoisonError::into_inner).clone();
    if state.is_none() {
        request(
            host.waker(),
            json!({"action":"status"}),
            "Checking account…",
        );
    }
    let response = state.unwrap_or_default();
    let pending = BUSY.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let busy = pending.is_some();
    let account = response["account"].as_str().unwrap_or("BharatCode");
    let signed = response["signed"].as_bool().unwrap_or(false);
    let notice = pending
        .as_deref()
        .or(response["notice"].as_str())
        .unwrap_or("Your chats are stored on this computer.");
    let mut controls = row()
        .center_y()
        .gap(4.0)
        .child(button::<H>(p, "status", "Refresh", busy))
        .child(if signed {
            button::<H>(p, "switch", "Switch account", busy)
        } else {
            button::<H>(p, "login", "Sign in", busy)
        });
    if signed {
        controls = controls.child(button::<H>(p, "logout", "Sign out", busy));
    }
    let mut rows = vec![
        setting(p, "bc-account", account, notice, controls),
        setting(
            p,
            "bc-membership",
            "BharatCode access",
            "Manage your plan or verify a student email.",
            button::<H>(p, "membership", "Open account", busy),
        ),
        setting(
            p,
            "bc-browse",
            "BharatCode Browse",
            response["browse"]
                .as_str()
                .unwrap_or("Pair the extension to use Chrome from a chat."),
            row()
                .center_y()
                .gap(4.0)
                .child(button::<H>(p, "browse", "Pair", busy))
                .child(button::<H>(p, "check", "Check", busy))
                .child(button::<H>(p, "disconnect", "Disable", busy)),
        ),
    ];
    let items = response["marketplace"].as_array();
    rows.push(setting(
        p,
        "bc-marketplace",
        "Marketplace",
        "Changes take effect next time you start this preview.",
        button::<H>(
            p,
            "marketplace",
            if items.is_some() {
                "Hide integrations"
            } else {
                "Manage integrations"
            },
            busy,
        ),
    ));
    if let Some(items) = items {
        for item in items {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            let Some(name) = item["name"].as_str() else {
                continue;
            };
            let description = item["description"].as_str().unwrap_or("");
            let mut controls = row().center_y().gap(4.0);
            if item["installed"] == true {
                if item["enabled"] == true {
                    controls =
                        controls.child(button::<H>(p, &format!("disable:{id}"), "Disable", busy));
                } else {
                    controls =
                        controls.child(button::<H>(p, &format!("enable:{id}"), "Enable", busy));
                }
                if item["bundled"] != true {
                    controls =
                        controls.child(button::<H>(p, &format!("uninstall:{id}"), "Remove", busy));
                }
            } else {
                controls =
                    controls.child(button::<H>(p, &format!("install:{id}"), "Install", busy));
            }
            rows.push(setting(
                p,
                &format!("bc-entry-{id}"),
                name,
                description,
                controls,
            ));
        }
    }
    col().w_full().child(list(p, "bc-settings", rows))
}

pub fn poll(s: &mut dyn SettingsHost, tx: &mut rune::Tx) -> bool {
    let current = revision();
    if !s.settings_open() || s.settings_pages().bc_revision == current {
        return false;
    }
    s.settings_pages_mut().bc_revision = current;
    tx.instant();
    true
}

pub fn diagnostics() -> Vec<u8> {
    // The launcher returns only bounded, allowlisted diagnostic records.
    let data =
        local(&json!({"action":"diagnostics"})).unwrap_or_else(|| json!({"available":false}));
    serde_json::to_vec_pretty(&data).unwrap_or_default()
}
