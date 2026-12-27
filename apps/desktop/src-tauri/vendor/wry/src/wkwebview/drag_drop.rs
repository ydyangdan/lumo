// Copyright 2020-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::{ffi::CStr, path::PathBuf};

use objc2::{
  ClassType, DeclaredClass,
  runtime::{Bool, ProtocolObject},
};
#[allow(deprecated)]
use objc2_app_kit::NSFilenamesPboardType;
use objc2_app_kit::{NSDragOperation, NSDraggingInfo};
use objc2_foundation::{NSArray, NSString, NSURL};

use crate::DragDropEvent;

use super::WryWebView;

fn drop_position(this: &WryWebView, drag_info: &ProtocolObject<dyn NSDraggingInfo>) -> (i32, i32) {
  // AppKit supplies window coordinates. The frontend hit-tests from the WebView's
  // top left, which can have a different origin from the window.
  let point = this.convertPoint_fromView(drag_info.draggingLocation(), None);
  let bounds = this.bounds();
  let x = point.x - bounds.origin.x;
  let y = point.y - bounds.origin.y;
  let top = if this.isFlipped() {
    y
  } else {
    bounds.size.height - y
  };
  (x.floor() as i32, top.floor() as i32)
}

pub(crate) unsafe fn collect_paths(drag_info: &ProtocolObject<dyn NSDraggingInfo>) -> Vec<PathBuf> {
  unsafe {
    let pb = drag_info.draggingPasteboard();
    let mut drag_drop_paths = Vec::new();

    // `readObjectsForClasses:options:` covers both sources publishing per-item
    // `public.file-url` types and the legacy `NSFilenamesPboardType` payload,
    // which `propertyListForType:` can fail to materialize even when
    // `availableTypeFromArray:` advertises it.
    let url_classes = NSArray::from_slice(&[NSURL::class()]);
    if let Some(items) = pb.readObjectsForClasses_options(&url_classes, None) {
      for item in items.iter() {
        if let Some(url) = item.downcast_ref::<NSURL>() {
          if !url.isFileURL() {
            continue;
          }
          // `filePathURL` resolves file reference URLs (`file:///.file/id=...`)
          // to file path URLs, and returns `None` when resolution fails.
          if let Some(path) = url.filePathURL().and_then(|url| url.path()) {
            let path = CStr::from_ptr(path.UTF8String()).to_string_lossy();
            drag_drop_paths.push(PathBuf::from(path.into_owned()));
          }
        }
      }
      if !drag_drop_paths.is_empty() {
        return drag_drop_paths;
      }
    }

    #[allow(deprecated)]
    {
      let types = NSArray::arrayWithObject(NSFilenamesPboardType);
      if pb.availableTypeFromArray(&types).is_some() {
        if let Some(paths) = pb.propertyListForType(NSFilenamesPboardType) {
          if let Ok(paths) = paths.downcast::<NSArray>() {
            for path in paths {
              if let Ok(path) = path.downcast::<NSString>() {
                let path = CStr::from_ptr(path.UTF8String()).to_string_lossy();
                drag_drop_paths.push(PathBuf::from(path.into_owned()));
              }
            }
          }
        }
      }
    }
    drag_drop_paths
  }
}

pub(crate) fn dragging_entered(
  this: &WryWebView,
  drag_info: &ProtocolObject<dyn NSDraggingInfo>,
) -> NSDragOperation {
  let paths = unsafe { collect_paths(drag_info) };
  let state = this.ivars();
  // Some sources provide data only through WebKit's drag session. Let WebKit
  // start that session when there is no local path for the native handler.
  let native = !paths.is_empty()
    && (state.drag_drop_handler)(DragDropEvent::Enter {
      paths,
      position: drop_position(this, drag_info),
    });
  state.native_file_drag.set(native);
  if native {
    NSDragOperation::Copy
  } else {
    unsafe { objc2::msg_send![super(this), draggingEntered: drag_info] }
  }
}

pub(crate) fn dragging_updated(
  this: &WryWebView,
  drag_info: &ProtocolObject<dyn NSDraggingInfo>,
) -> NSDragOperation {
  let state = this.ivars();
  if state.native_file_drag.get() {
    (state.drag_drop_handler)(DragDropEvent::Over {
      position: drop_position(this, drag_info),
    });
    return NSDragOperation::Copy;
  }
  unsafe { objc2::msg_send![super(this), draggingUpdated: drag_info] }
}

pub(crate) fn perform_drag_operation(
  this: &WryWebView,
  drag_info: &ProtocolObject<dyn NSDraggingInfo>,
) -> Bool {
  let state = this.ivars();
  if state.native_file_drag.replace(false) {
    let paths = unsafe { collect_paths(drag_info) };
    let has_paths = !paths.is_empty();
    let handled = (state.drag_drop_handler)(DragDropEvent::Drop {
      paths,
      position: drop_position(this, drag_info),
    });
    return Bool::new(has_paths && handled);
  }
  unsafe { objc2::msg_send![super(this), performDragOperation: drag_info] }
}

pub(crate) fn dragging_exited(this: &WryWebView, drag_info: &ProtocolObject<dyn NSDraggingInfo>) {
  let state = this.ivars();
  if state.native_file_drag.replace(false) {
    (state.drag_drop_handler)(DragDropEvent::Leave);
  } else {
    unsafe { objc2::msg_send![super(this), draggingExited: drag_info] }
  }
}
