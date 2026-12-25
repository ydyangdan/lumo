
// Fork-only integration test. The test executable runs with a temporary HOME.
#[cfg(all(test, target_os = "macos"))]
#[tokio::test]
async fn zcode_desktop_installed_app() {
    let detection = zcode_desktop::detect().await;
    assert_eq!(detection["installed"], true, "{detection}");
    assert_eq!(detection["desktopBundle"], true);
    let mut a: Agent = serde_json::from_value(json!({
        "id":"zcode","protocol":"zcode","command":"zcode","args":["app-server"],"name":"ZCode"
    })).unwrap();
    prepare_agent_launch(&mut a, "/usr/bin:/bin").await.unwrap();
    let app = user_home::directory().unwrap().join("Applications/ZCode.app/Contents");
    assert_eq!(PathBuf::from(&a.command), app.join("MacOS/ZCode"));
    assert_eq!(PathBuf::from(&a.args[0]), app.join("Resources/glm/zcode.cjs"));
    assert_eq!(a.args[1], "app-server");
    assert_eq!(a.env["ELECTRON_RUN_AS_NODE"], "1");
    assert_eq!(PathBuf::from(&a.env["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"]),
        app.join("Resources/config/provider/zcode-builtin.json"));
    let meta = app.join("Resources/glm/.node-bundle-meta.json");
    let saved = std::fs::read(&meta).unwrap();
    std::fs::write(&meta, "{}").unwrap();
    let unavailable = zcode_desktop::detect().await;
    assert_eq!(unavailable["installed"], false);
    assert_eq!(unavailable["desktopBundle"], true);
    std::fs::write(&meta, saved).unwrap();
    assert_eq!(zcode_desktop::detect().await["installed"], true);
}
