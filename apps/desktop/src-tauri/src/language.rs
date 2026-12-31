use serde::{Deserialize, Serialize};
#[cfg(feature = "desktop")]
use std::fs;
#[cfg(feature = "desktop")]
use std::path::PathBuf;
#[cfg(feature = "desktop")]
use std::sync::Mutex;
#[cfg(feature = "desktop")]
use tauri::{AppHandle, Emitter, Manager, Webview};

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
pub enum Preference {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "zh-CN")]
    Chinese,
    #[serde(rename = "en")]
    English,
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Locale {
    Chinese,
    English,
}

impl Locale {
    pub fn text<'a>(self, chinese: &'a str, english: &'a str) -> &'a str {
        match self {
            Self::Chinese => chinese,
            Self::English => english,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLanguage {
    preference: Preference,
    system_language: String,
    revision: u32,
}

impl AppLanguage {
    pub fn locale(&self) -> Locale {
        match self.preference {
            Preference::Chinese => Locale::Chinese,
            Preference::English => Locale::English,
            Preference::System => {
                let language = self
                    .system_language
                    .trim()
                    .split(['-', '_'])
                    .next()
                    .unwrap_or_default();
                if language.eq_ignore_ascii_case("zh") {
                    Locale::Chinese
                } else {
                    Locale::English
                }
            }
        }
    }
}

// Background Windows process launches do not always have an AppHandle.
// Keep the resolved display language available to their error messages.
#[cfg(all(windows, feature = "desktop"))]
static DESKTOP_LOCALE: Mutex<Option<Locale>> = Mutex::new(None);

#[cfg(any(not(feature = "desktop"), windows))]
pub(crate) fn host_locale() -> Locale {
    #[cfg(all(windows, feature = "desktop"))]
    if let Some(locale) = *DESKTOP_LOCALE.lock().unwrap() {
        return locale;
    }
    AppLanguage {
        preference: Preference::System,
        system_language: system_language(),
        revision: 0,
    }
    .locale()
}

#[cfg(feature = "desktop")]
pub struct Language {
    path: PathBuf,
    current: Mutex<AppLanguage>,
}

#[cfg(feature = "desktop")]
pub(crate) fn current_locale(app: &AppHandle) -> Locale {
    if let Some(language) = app.try_state::<Language>() {
        return language.current.lock().unwrap().locale();
    }
    AppLanguage {
        preference: Preference::System,
        system_language: system_language(),
        revision: 0,
    }
    .locale()
}

#[cfg(feature = "desktop")]
pub fn install(app: &AppHandle) -> tauri::Result<Locale> {
    let path = app.path().app_config_dir()?.join("language.json");
    let preference = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let current = AppLanguage {
        preference,
        system_language: system_language(),
        revision: 0,
    };
    let locale = current.locale();
    #[cfg(windows)]
    {
        *DESKTOP_LOCALE.lock().unwrap() = Some(locale);
    }
    app.manage(Language {
        path,
        current: Mutex::new(current),
    });
    Ok(locale)
}

#[cfg(feature = "desktop")]
fn update(app: &AppHandle, preference: Option<Preference>) -> Result<AppLanguage, String> {
    let language = app.state::<Language>();
    let mut current = language.current.lock().unwrap();
    let mut next = AppLanguage {
        preference: preference.unwrap_or(current.preference),
        system_language: system_language(),
        revision: current.revision,
    };
    let previous_locale = current.locale();
    let next_locale = next.locale();
    if next.preference != current.preference {
        crate::storage::save(&language.path, &serde_json::json!(next.preference))?;
    }
    if previous_locale != next_locale {
        // The persistent setting remains usable even if the native menu cannot refresh.
        if let Err(error) = crate::menu::set_locale(app, next_locale) {
            eprintln!("Could not refresh the application menu language: {error}");
        }
    }
    let changed =
        current.preference != next.preference || current.system_language != next.system_language;
    if changed {
        next.revision += 1;
    }
    #[cfg(windows)]
    if previous_locale != next_locale {
        *DESKTOP_LOCALE.lock().unwrap() = Some(next_locale);
    }
    *current = next.clone();
    drop(current);
    if changed {
        use tauri::EventTarget;
        for label in ["main", "pet", "voice", "skydive"] {
            let _ = app.emit_to(
                EventTarget::webview_window(label),
                "lumo-language-changed",
                &next,
            );
        }
    }
    Ok(next)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn get_app_language(app: AppHandle, view: Webview) -> Result<AppLanguage, String> {
    if view.label() != view.window().label()
        || !matches!(view.label(), "main" | "pet" | "voice" | "skydive")
    {
        return Err("Invalid application language request".into());
    }
    update(&app, None)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn set_app_language(
    app: AppHandle,
    view: Webview,
    preference: Preference,
) -> Result<AppLanguage, String> {
    if view.label() != "main" || view.window().label() != "main" {
        return Err("Invalid application language setting source".into());
    }
    update(&app, Some(preference))
}

#[cfg(target_os = "macos")]
fn system_language() -> String {
    objc2_foundation::NSLocale::preferredLanguages()
        .firstObject()
        .map(|language| language.to_string())
        .unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn system_language() -> String {
    use windows_sys::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
    let mut count = 0;
    let mut length = 0;
    // The first call measures a double-null-terminated list of UTF-16 names.
    if unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut count,
            std::ptr::null_mut(),
            &mut length,
        )
    } == 0
        || length == 0
    {
        return String::new();
    }
    let mut names = vec![0; length as usize];
    if unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut count,
            names.as_mut_ptr(),
            &mut length,
        )
    } == 0
    {
        return String::new();
    }
    String::from_utf16_lossy(names.split(|unit| *unit == 0).next().unwrap_or_default())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn system_language() -> String {
    let read = |key| {
        std::env::var(key)
            .ok()
            .filter(|value| !value.trim().is_empty())
    };
    let locale = read("LC_ALL")
        .or_else(|| read("LC_MESSAGES"))
        .or_else(|| read("LANG"));
    if matches!(
        locale.as_deref(),
        Some("C" | "POSIX" | "C.UTF-8" | "C.utf8")
    ) {
        return String::new();
    }
    read("LANGUAGE")
        .and_then(|languages| {
            languages
                .split(':')
                .find(|value| !value.is_empty())
                .map(str::to_owned)
        })
        .or(locale)
        .unwrap_or_default()
}
