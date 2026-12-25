use std::collections::{BTreeMap, HashSet};
use std::sync::Mutex;
use tauri::{
    menu::{AboutMetadata, Menu, MenuItem, MenuItemKind, PredefinedMenuItem as Native, Submenu},
    AppHandle, Emitter, Manager, Webview,
};
use tauri_plugin_global_shortcut::{Modifiers, Shortcut};

type Bindings = BTreeMap<String, String>;

pub struct ShortcutMenu {
    items: BTreeMap<String, MenuItem<tauri::Wry>>,
    bindings: Mutex<Bindings>,
    #[cfg(target_os = "macos")]
    pub recording: std::sync::atomic::AtomicBool,
}

#[cfg(target_os = "macos")]
impl ShortcutMenu {
    pub fn matches_search(&self, binding: &str) -> bool {
        self.bindings.lock().unwrap()["search"] == binding
    }
}

#[tauri::command]
pub fn set_app_shortcuts(app: AppHandle, view: Webview, bindings: Bindings) -> Result<(), String> {
    if view.label() != "main" || view.window().label() != "main" {
        return Err("快捷键设置来源无效".into());
    }
    let menu = app.state::<ShortcutMenu>();
    if bindings.len() != menu.items.len() || bindings.keys().ne(menu.items.keys()) {
        return Err("快捷键命令无效".into());
    }
    let mut unique = HashSet::new();
    for binding in bindings.values() {
        let shortcut: Shortcut = binding.parse().map_err(|_| "快捷键格式无效")?;
        if !shortcut
            .mods
            .intersects(Modifiers::CONTROL | Modifiers::SUPER)
            || !unique.insert(shortcut.id)
        {
            return Err("快捷键无效或重复".into());
        }
    }
    let previous = menu.bindings.lock().unwrap().clone();
    let changed = bindings
        .iter()
        // The renderer routes Find according to focus, so Monaco keeps its shortcut.
        .filter(|(id, binding)| id.as_str() != "findMessage" && previous[*id] != **binding);
    for (id, binding) in changed.clone() {
        if let Err(error) = menu.items[id].set_accelerator(Some(binding.as_str())) {
            for (id, _) in changed {
                let _ = menu.items[id].set_accelerator(Some(previous[id].as_str()));
            }
            return Err(error.to_string());
        }
    }
    *menu.bindings.lock().unwrap() = bindings;
    Ok(())
}

#[tauri::command]
pub fn set_app_shortcut_recording(
    app: AppHandle,
    view: Webview,
    recording: bool,
) -> Result<(), String> {
    if view.label() != "main" || view.window().label() != "main" {
        return Err("快捷键录制来源无效".into());
    }
    #[cfg(target_os = "macos")]
    app.state::<ShortcutMenu>()
        .recording
        .store(recording, std::sync::atomic::Ordering::Relaxed);
    #[cfg(not(target_os = "macos"))]
    let _ = (app, recording);
    Ok(())
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let primary = if cfg!(target_os = "macos") {
        "Cmd"
    } else {
        "Ctrl"
    };
    let mut bindings: Bindings =
        serde_json::from_str(include_str!("../../src/lib/app-shortcut-defaults.json"))
            .expect("valid bundled shortcuts");
    for binding in bindings.values_mut() {
        *binding = binding.replace("CmdOrCtrl", primary);
    }
    let item = |id: &str, text: &str, shortcut: Option<&str>| {
        MenuItem::with_id(app, id, text, true, shortcut)
    };
    let separator = || Native::separator(app);
    let application = Submenu::with_items(
        app,
        "Lumo",
        true,
        &[
            &Native::about(
                app,
                Some("关于 Lumo"),
                Some(AboutMetadata {
                    name: Some("Lumo".into()),
                    version: Some(app.package_info().version.to_string()),
                    ..Default::default()
                }),
            )?,
            &item("settings", "设置…", Some(&bindings["settings"]))?,
            &item("updates", "检查更新…", None)?,
            &separator()?,
            #[cfg(not(windows))]
            &Native::services(app, Some("服务"))?,
            #[cfg(not(windows))]
            &separator()?,
            &Native::hide(app, Some("隐藏 Lumo"))?,
            #[cfg(not(windows))]
            &Native::hide_others(app, Some("隐藏其他应用"))?,
            #[cfg(not(windows))]
            &Native::show_all(app, Some("显示全部"))?,
            &separator()?,
            &Native::quit(app, Some("退出 Lumo"))?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &item("new", "新建会话", Some(&bindings["new"]))?,
            &item("project", "添加项目…", Some(&bindings["project"]))?,
            &item("search", "全局搜索…", Some(&bindings["search"]))?,
            &separator()?,
            &Native::close_window(app, Some("关闭窗口"))?,
        ],
    )?;
    #[cfg(target_os = "macos")]
    let (undo, redo, select_all) = (
        item("edit-undo", "撤销", Some("CmdOrCtrl+Z"))?,
        item("edit-redo", "重做", Some("CmdOrCtrl+Shift+Z"))?,
        item("edit-select-all", "全选", Some("CmdOrCtrl+A"))?,
    );
    #[cfg(not(target_os = "macos"))]
    let (undo, redo, select_all) = (
        Native::undo(app, Some("撤销"))?,
        Native::redo(app, Some("重做"))?,
        Native::select_all(app, Some("全选"))?,
    );
    let edit = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &undo,
            &redo,
            &separator()?,
            &Native::cut(app, Some("剪切"))?,
            &Native::copy(app, Some("复制"))?,
            &Native::paste(app, Some("粘贴"))?,
            &select_all,
            &separator()?,
            &item("findMessage", "在当前会话查找消息…", None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "视图",
        true,
        &[
            &item("sidebar", "展开 / 收起会话列表", Some(&bindings["sidebar"]))?,
            &item("tools", "展开 / 收起工具面板", Some(&bindings["tools"]))?,
            &item("pet", "显示桌面 Lumo", None)?,
            &separator()?,
            // The predefined fullscreen item is disabled on Windows.
            #[cfg(windows)]
            &item("toggle-fullscreen", "切换全屏", None)?,
            #[cfg(not(windows))]
            &Native::fullscreen(app, Some("进入全屏"))?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &Native::minimize(app, Some("最小化"))?,
            &Native::maximize(app, Some("缩放"))?,
            &separator()?,
            &item("main", "显示主窗口", None)?,
        ],
    )?;
    let help = Submenu::with_items(
        app,
        "帮助",
        true,
        &[
            &item("shortcuts", "键盘快捷键", None)?,
            &item("help", "使用说明", None)?,
        ],
    )?;
    let mut items = BTreeMap::new();
    for submenu in [&application, &file, &edit, &view] {
        for item in submenu.items()? {
            if let MenuItemKind::MenuItem(item) = item {
                let id = item.id().as_ref();
                if bindings.contains_key(id) {
                    items.insert(id.to_owned(), item);
                }
            }
        }
    }
    app.manage(ShortcutMenu {
        items,
        bindings: Mutex::new(bindings),
        #[cfg(target_os = "macos")]
        recording: Default::default(),
    });
    app.set_menu(Menu::with_items(
        app,
        &[&application, &file, &edit, &view, &window, &help],
    )?)?;
    #[cfg(target_os = "macos")]
    {
        window.set_as_windows_menu_for_nsapp()?;
        help.set_as_help_menu_for_nsapp()?;
    }
    Ok(())
}
pub fn action(app: &AppHandle, id: &str) {
    match id {
        #[cfg(windows)]
        "toggle-fullscreen" => {
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(fullscreen) = window.is_fullscreen() {
                    let _ = window.set_fullscreen(!fullscreen);
                }
            }
        }
        #[cfg(target_os = "macos")]
        "edit-undo" | "edit-redo" | "edit-select-all" => {
            let action = match id {
                "edit-redo" => "redo",
                "edit-select-all" => "selectAll",
                _ => "undo",
            };
            let _ = app.run_on_main_thread(move || crate::macos::editor_edit(action));
        }
        "main" => {
            let _ = crate::focus_main(app.clone());
        }
        "pet" => {
            let _ = crate::show_pet(app.clone());
        }
        _ => {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
            }
            let _ = app.emit_to("main", "app-menu", id);
        }
    }
}
