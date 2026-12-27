//! Native accessibility APIs avoid slow per-property Apple Events round trips.
use core_foundation::{
    array::CFArray,
    base::{CFType, CFTypeRef, TCFType},
    boolean::CFBoolean,
    number::CFNumber,
    string::{CFString, CFStringRef},
};
use serde_json::{json, Value};
use std::{
    ptr,
    time::{Duration, Instant},
};
#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn CFGetTypeID(value: CFTypeRef) -> usize;
    fn CFNullGetTypeID() -> usize;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetType(value: CFTypeRef) -> u32;
    fn AXValueGetValue(value: CFTypeRef, kind: u32, output: *mut std::ffi::c_void) -> u8;
    #[cfg(test)]
    fn AXValueCreate(kind: u32, input: *const std::ffi::c_void) -> CFTypeRef;
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
    fn AXUIElementCopyAttributeValue(
        element: CFTypeRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> i32;
    fn AXUIElementCopyMultipleAttributeValues(
        element: CFTypeRef,
        attributes: CFTypeRef,
        options: u32,
        values: *mut CFTypeRef,
    ) -> i32;
    fn AXUIElementSetAttributeValue(
        element: CFTypeRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> i32;
    fn AXUIElementPerformAction(element: CFTypeRef, action: CFStringRef) -> i32;
    fn AXUIElementSetMessagingTimeout(element: CFTypeRef, timeout: f32) -> i32;
    fn CGEventCreateKeyboardEvent(
        source: *const std::ffi::c_void,
        key: u16,
        down: bool,
    ) -> CFTypeRef;
    fn CGEventSetFlags(event: CFTypeRef, flags: u64);
    fn CGEventPostToPid(pid: i32, event: CFTypeRef);
}
fn attribute(element: &CFType, name: &str) -> Option<CFType> {
    let mut value = ptr::null();
    let key = CFString::new(name);
    let status = unsafe {
        AXUIElementCopyAttributeValue(
            element.as_CFTypeRef(),
            key.as_concrete_TypeRef(),
            &mut value,
        )
    };
    if status == 0 && !value.is_null() {
        Some(unsafe { CFType::wrap_under_create_rule(value) })
    } else {
        None
    }
}
fn children(element: &CFType, name: &str) -> Vec<(usize, CFType)> {
    children_value(attribute(element, name).as_ref())
}
// Read several attributes in one AX round trip. Unsupported batch reads fall
// back to individual reads; no write is retried through this fallback.
fn attributes(element: &CFType, names: &[&str]) -> Vec<Option<CFType>> {
    let keys = names
        .iter()
        .map(|name| CFString::new(name))
        .collect::<Vec<_>>();
    let keys = CFArray::from_CFTypes(&keys);
    let mut pointer = ptr::null();
    let status = unsafe {
        AXUIElementCopyMultipleAttributeValues(
            element.as_CFTypeRef(),
            keys.as_CFTypeRef(),
            0,
            &mut pointer,
        )
    };
    if !pointer.is_null() {
        let result = unsafe { CFType::wrap_under_create_rule(pointer) };
        if status == 0 {
            if let Some(values) = batch_values(&result, names.len()) {
                return values;
            }
        }
    }
    names.iter().map(|name| attribute(element, name)).collect()
}
// Missing and per-attribute error values occupy their original slot. Only an
// invalid batch shape triggers the existing, read-only per-attribute fallback.
fn batch_values(result: &CFType, count: usize) -> Option<Vec<Option<CFType>>> {
    let values = result.downcast::<CFArray>()?;
    if values.len() as usize != count {
        return None;
    }
    Some(
        values
            .get_all_values()
            .into_iter()
            .map(|pointer| {
                if pointer.is_null() {
                    return None;
                }
                let kind = unsafe { CFGetTypeID(pointer) };
                if kind == unsafe { CFNullGetTypeID() }
                    || (kind == unsafe { AXValueGetTypeID() }
                        && unsafe { AXValueGetType(pointer) } == 5)
                {
                    None
                } else {
                    Some(unsafe { CFType::wrap_under_get_rule(pointer) })
                }
            })
            .collect(),
    )
}
fn pair(value: Option<&CFType>, kind: u32) -> Option<[f64; 2]> {
    let pointer = value?.as_CFTypeRef();
    if unsafe { CFGetTypeID(pointer) != AXValueGetTypeID() || AXValueGetType(pointer) != kind } {
        return None;
    }
    let mut output = [0.0f64; 2];
    if unsafe { AXValueGetValue(pointer, kind, output.as_mut_ptr().cast()) } == 0
        || output.iter().any(|v| !v.is_finite())
    {
        return None;
    }
    Some(output)
}
fn frame(position: Option<&CFType>, size: Option<&CFType>) -> Option<[f64; 4]> {
    let [x, y] = pair(position, 1)?;
    let [width, height] = pair(size, 2)?;
    (width > 0.0 && height > 0.0).then_some([x, y, width, height])
}
fn frame_matches(expected: &Value, current: Option<[f64; 4]>) -> bool {
    // Geometry is supplementary: some valid AX controls expose none.
    if expected.is_null() {
        return true;
    }
    let Some(values) = expected.as_array().filter(|v| v.len() == 4) else {
        return false;
    };
    let Some(current) = current else {
        return false;
    };
    values.iter().zip(current).all(|(old, fresh)| {
        old.as_f64()
            .is_some_and(|old| old.is_finite() && (old - fresh).abs() <= 1.0)
    })
}
fn as_string(value: &Option<CFType>) -> String {
    value
        .as_ref()
        .and_then(|v| v.downcast::<CFString>())
        .map(|s| s.to_string().chars().take(1500).collect())
        .unwrap_or_default()
}
fn identity(element: &CFType) -> (Value, bool, Option<[f64; 4]>) {
    let values = attributes(
        element,
        &[
            "AXRole",
            "AXSubrole",
            "AXTitle",
            "AXDescription",
            "AXIdentifier",
            "AXPlaceholderValue",
            "AXEnabled",
            "AXPosition",
            "AXSize",
        ],
    );
    let enabled = values[6]
        .as_ref()
        .and_then(|v| v.downcast::<CFBoolean>())
        .map(bool::from)
        .unwrap_or(true);
    (
        json!({"role":as_string(&values[0]),"subrole":as_string(&values[1]),"name":as_string(&values[2]),"description":as_string(&values[3]),"identifier":as_string(&values[4]),"placeholder":as_string(&values[5])}),
        enabled,
        frame(values[7].as_ref(), values[8].as_ref()),
    )
}
fn children_value(value: Option<&CFType>) -> Vec<(usize, CFType)> {
    value
        .and_then(|v| v.downcast::<CFArray>())
        .map(|array| {
            array
                .get_all_values()
                .into_iter()
                .take(250)
                .enumerate()
                .filter(|(_, p)| !p.is_null())
                .map(|(index, p)| (index, unsafe { CFType::wrap_under_get_rule(p) }))
                .collect()
        })
        .unwrap_or_default()
}
fn child(element: &CFType, name: &str, index: usize) -> Option<CFType> {
    if index >= 250 {
        return None;
    }
    let array = attribute(element, name)?.downcast::<CFArray>()?;
    // Retain only the requested child, not every sibling along each path level.
    let pointer = *array.get(index as isize)?;
    if pointer.is_null() {
        None
    } else {
        Some(unsafe { CFType::wrap_under_get_rule(pointer) })
    }
}
pub(super) fn check_permission() -> Result<(), String> {
    if unsafe { AXIsProcessTrusted() } {
        Ok(())
    } else {
        Err(super::permissions::denied("辅助功能"))
    }
}

// NSRunningApplication may refuse activation from a background GUI host on
// macOS 14 while allowing a short-lived osascript process. The explicit
// AXFrontmost setter is a native alternative; never retry an ambiguous AX error.
pub(super) fn activate(pid: i32) -> Result<bool, String> {
    if unsafe { !AXIsProcessTrusted() } {
        return Ok(false);
    }
    let pointer = unsafe { AXUIElementCreateApplication(pid) };
    if pointer.is_null() {
        return Err("应用已退出".into());
    }
    let app = unsafe { CFType::wrap_under_create_rule(pointer) };
    unsafe {
        AXUIElementSetMessagingTimeout(pointer, 0.25);
    }
    let status = unsafe {
        AXUIElementSetAttributeValue(
            app.as_CFTypeRef(),
            CFString::new("AXFrontmost").as_concrete_TypeRef(),
            CFBoolean::true_value().as_CFTypeRef(),
        )
    };
    match status {
        0 => Ok(true),
        // Unsupported/not-implemented cannot have dispatched this setter.
        -25205 | -25208 => Ok(false),
        _ => Err(format!(
            "原生激活结果待核对（辅助功能错误 {status}），请先读取前台应用"
        )),
    }
}

pub fn execute(
    pid: i32,
    request: &Value,
    before_write: impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    check_permission()?;
    let pointer = unsafe { AXUIElementCreateApplication(pid) };
    if pointer.is_null() {
        return Err("应用已退出".into());
    }
    let app = unsafe { CFType::wrap_under_create_rule(pointer) };
    unsafe {
        AXUIElementSetMessagingTimeout(pointer, 0.25);
    }
    match request["action"].as_str().unwrap_or("") {
        "snapshot" => {
            fn walk(
                element: CFType,
                path: Vec<usize>,
                nodes: &mut Vec<Value>,
                deadline: Instant,
                truncated: &mut bool,
                compact: bool,
                visited: &mut usize,
            ) {
                *visited += 1;
                if nodes.len() >= 250 || *visited >= 4000 || Instant::now() >= deadline {
                    *truncated = true;
                    return;
                }
                let (mut node, enabled, geometry) = identity(&element);
                node["frame"] = json!(geometry);
                node["path"] = json!(path);
                // NSSecureTextField commonly reports AXTextField + secure subrole.
                // Freefall prunes the entire secure subtree before reading its value.
                if node["role"].as_str().unwrap_or("").is_empty()
                    || node["role"] == "AXSecureTextField"
                    || node["subrole"] == "AXSecureTextField"
                {
                    return;
                }
                // Secure role/subrole was checked above before asking for AXValue
                // or children. Keep this as a separate batch for privacy.
                let detail = attributes(&element, &["AXValue", "AXChildren"]);
                node["value"] = detail[0]
                    .as_ref()
                    .map(|v| {
                        if let Some(s) = v.downcast::<CFString>() {
                            json!(s.to_string().chars().take(1500).collect::<String>())
                        } else if let Some(n) = v.downcast::<CFNumber>() {
                            json!(n.to_f64())
                        } else if let Some(b) = v.downcast::<CFBoolean>() {
                            json!(bool::from(b))
                        } else {
                            Value::Null
                        }
                    })
                    .unwrap_or(Value::Null);
                node["enabled"] = json!(enabled);
                let useful = !compact
                    || node["role"] == "AXWindow"
                    || !node["name"].as_str().unwrap_or("").is_empty()
                    || !node["description"].as_str().unwrap_or("").is_empty()
                    || !node["value"].as_str().unwrap_or("").is_empty()
                    || [
                        "AXTextField",
                        "AXTextArea",
                        "AXComboBox",
                        "AXButton",
                        "AXCheckBox",
                        "AXRadioButton",
                        "AXLink",
                        "AXPopUpButton",
                    ]
                    .contains(&node["role"].as_str().unwrap_or(""));
                if useful {
                    nodes.push(node);
                }
                if path.len() >= if compact { 20 } else { 8 } {
                    *truncated = true;
                    return;
                }
                for (index, child) in children_value(detail[1].as_ref()) {
                    if nodes.len() >= 250 || *visited >= 4000 || Instant::now() >= deadline {
                        *truncated = true;
                        break;
                    }
                    let mut next = path.clone();
                    next.push(index);
                    walk(child, next, nodes, deadline, truncated, compact, visited);
                }
            }
            let mut nodes = Vec::new();
            let mut truncated = false;
            let compact = request["compact"] == true;
            let mut visited = 0;
            let deadline = Instant::now() + Duration::from_secs(8);
            for (i, window) in children(&app, "AXWindows").into_iter().take(5) {
                walk(
                    window,
                    vec![i],
                    &mut nodes,
                    deadline,
                    &mut truncated,
                    compact,
                    &mut visited,
                );
            }
            if nodes.is_empty() {
                check_permission()?;
                return Err(super::NO_READABLE_WINDOW.into());
            }
            Ok(json!({"nodes":nodes,"truncated":truncated}))
        }
        "click" | "fill" => {
            let path = request["path"]
                .as_array()
                .filter(|p| !p.is_empty() && p.len() <= 20)
                .ok_or("界面节点路径无效")?;
            let mut element = app;
            for (i, index) in path.iter().enumerate() {
                element = child(
                    &element,
                    if i == 0 { "AXWindows" } else { "AXChildren" },
                    index.as_u64().ok_or("节点路径无效")? as usize,
                )
                .ok_or("界面已变化，请重新读取快照")?;
            }
            let (current, enabled, geometry) = identity(&element);
            if current != request["identity"] {
                return Err("界面已变化，请重新读取快照再操作".into());
            }
            if current["role"] == "AXSecureTextField" || current["subrole"] == "AXSecureTextField" {
                return Err("密码控件请由用户操作".into());
            }
            if !frame_matches(&request["frame"], geometry) {
                return Err("控件位置或尺寸已变化，请重新读取快照再操作".into());
            }
            if !enabled {
                return Err("控件已禁用，请重新读取界面".into());
            }
            before_write()?;
            // A screenshot probe may have set this exact AX element's timeout
            // to 80 ms. Setting only the application timeout does not override
            // it, so restore the input budget on the actual mutation target.
            unsafe {
                AXUIElementSetMessagingTimeout(element.as_CFTypeRef(), 0.25);
            }
            let result = if request["action"] == "click" {
                unsafe {
                    AXUIElementPerformAction(
                        element.as_CFTypeRef(),
                        CFString::new("AXPress").as_concrete_TypeRef(),
                    )
                }
            } else {
                if !["AXTextField", "AXTextArea", "AXComboBox"]
                    .contains(&current["role"].as_str().unwrap_or(""))
                {
                    return Err("此节点不是可填写的文本控件".into());
                }
                let text = CFString::new(request["text"].as_str().ok_or("缺少文本")?);
                unsafe {
                    AXUIElementSetAttributeValue(
                        element.as_CFTypeRef(),
                        CFString::new("AXValue").as_concrete_TypeRef(),
                        text.as_CFTypeRef(),
                    )
                }
            };
            if result != 0 {
                return Err(format!(
                    "应用不支持此操作或界面已变化（辅助功能错误 {result}），请重新读取快照"
                ));
            }
            Ok(json!({"done":true,"next":"重新读取应用界面确认操作结果"}))
        }
        "key" => {
            super::validate_key_chord(request)?;
            let key = request["key"].as_str().ok_or("缺少按键")?.to_lowercase();
            let code = match key.as_str() {
                "a" => 0,
                "s" => 1,
                "d" => 2,
                "f" => 3,
                "h" => 4,
                "g" => 5,
                "z" => 6,
                "x" => 7,
                "c" => 8,
                "v" => 9,
                "b" => 11,
                "q" => 12,
                "w" => 13,
                "e" => 14,
                "r" => 15,
                "y" => 16,
                "t" => 17,
                "1" => 18,
                "2" => 19,
                "3" => 20,
                "4" => 21,
                "6" => 22,
                "5" => 23,
                "9" => 25,
                "7" => 26,
                "8" => 28,
                "0" => 29,
                "o" => 31,
                "u" => 32,
                "i" => 34,
                "p" => 35,
                "l" => 37,
                "j" => 38,
                "k" => 40,
                "n" => 45,
                "m" => 46,
                "enter" => 36,
                "tab" => 48,
                "space" => 49,
                "backspace" => 51,
                "escape" => 53,
                "home" => 115,
                "pageup" => 116,
                "delete" => 117,
                "end" => 119,
                "pagedown" => 121,
                "left" => 123,
                "right" => 124,
                "down" => 125,
                "up" => 126,
                _ => return Err("不支持的快捷键".into()),
            };
            let mut flags = 0;
            for modifier in request["modifiers"].as_array().into_iter().flatten() {
                flags |= match modifier.as_str() {
                    Some("command") => 1 << 20,
                    Some("control") => 1 << 18,
                    Some("option") => 1 << 19,
                    Some("shift") => 1 << 17,
                    _ => return Err("无效的快捷键修饰键".into()),
                };
            }
            // Once a key-down is posted, always post its matching key-up.
            before_write()?;
            for down in [true, false] {
                let event = unsafe { CGEventCreateKeyboardEvent(ptr::null(), code, down) };
                if event.is_null() {
                    return Err("无法创建键盘事件".into());
                }
                let event = unsafe { CFType::wrap_under_create_rule(event) };
                unsafe {
                    CGEventSetFlags(event.as_CFTypeRef(), flags);
                    CGEventPostToPid(pid, event.as_CFTypeRef());
                }
            }
            Ok(json!({"sent":true,"next":"重新读取应用界面确认快捷键已生效"}))
        }
        _ => Err("未知辅助功能操作".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ax_value(kind: u32, pair: [f64; 2]) -> CFType {
        let pointer = unsafe { AXValueCreate(kind, pair.as_ptr().cast()) };
        assert!(!pointer.is_null());
        unsafe { CFType::wrap_under_create_rule(pointer) }
    }
    #[test]
    fn batched_values_keep_error_slots_and_reject_invalid_shapes() {
        let first = CFString::new("first");
        let last = CFString::new("last");
        let code = -25205i32;
        let error = unsafe {
            CFType::wrap_under_create_rule(AXValueCreate(5, (&code as *const i32).cast()))
        };
        let array = CFArray::from_copyable(&[
            first.as_CFTypeRef(),
            error.as_CFTypeRef(),
            ptr::null(),
            last.as_CFTypeRef(),
        ]);
        let values = batch_values(&array.as_CFType(), 4).unwrap();
        assert_eq!(as_string(&values[0]), "first");
        assert!(values[1].is_none());
        assert!(values[2].is_none());
        assert_eq!(as_string(&values[3]), "last");
        assert!(batch_values(&array.as_CFType(), 3).is_none());
        assert!(batch_values(&first.as_CFType(), 1).is_none());
    }
    #[test]
    fn geometry_is_typed_finite_positive_and_rechecked_with_tolerance() {
        let position = ax_value(1, [10.0, 20.0]);
        let size = ax_value(2, [80.0, 30.0]);
        assert_eq!(
            frame(Some(&position), Some(&size)),
            Some([10.0, 20.0, 80.0, 30.0])
        );
        assert!(frame(Some(&size), Some(&position)).is_none());
        assert!(frame(Some(&position), Some(&ax_value(2, [0.0, 10.0]))).is_none());
        assert!(frame(Some(&ax_value(1, [f64::NAN, 20.0])), Some(&size)).is_none());
        let expected = json!([10.0, 20.0, 80.0, 30.0]);
        assert!(frame_matches(&expected, Some([11.0, 20.0, 80.0, 30.0])));
        assert!(!frame_matches(&expected, Some([11.1, 20.0, 80.0, 30.0])));
        assert!(!frame_matches(&expected, None));
        assert!(frame_matches(&Value::Null, None));
        assert!(!frame_matches(&json!([1, 2]), Some([1.0, 2.0, 3.0, 4.0])));
    }
    #[test]
    fn sparse_children_preserve_their_actual_path_indices() {
        let first = CFString::new("first");
        let second = CFString::new("second");
        let array =
            CFArray::from_copyable(&[first.as_CFTypeRef(), ptr::null(), second.as_CFTypeRef()]);
        let children = children_value(Some(&array.as_CFType()));
        assert_eq!(
            children.iter().map(|(index, _)| *index).collect::<Vec<_>>(),
            vec![0, 2]
        );
        assert_eq!(
            children[1].1.downcast::<CFString>().unwrap().to_string(),
            "second"
        );
    }
}
