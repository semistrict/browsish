use std::collections::HashMap;

use bvs_proto::{
    AX_FLAG_CHECKED, AX_FLAG_CHECKED_MIXED, AX_FLAG_DISABLED, AX_FLAG_EXPANDED, AX_FLAG_FOCUSABLE,
    AX_FLAG_FOCUSED, AX_FLAG_HAS_EXPANDED, AX_FLAG_MODAL, AX_FLAG_MULTILINE, AX_FLAG_PRESSED,
    AX_FLAG_READONLY, AX_FLAG_REQUIRED, AX_FLAG_SELECTED, AxNode, Rect, ServerMessage,
};
use serde_json::Value;

const MAX_AX_NODES: usize = 2048;

/// Extracts a `backendDOMNodeId -> viewport Rect` map from a CDP `DOMSnapshot.captureSnapshot` result.
pub fn extract_dom_bounds(snapshot: &Value) -> HashMap<u32, Rect> {
    let mut map = HashMap::new();
    let Some(doc) = snapshot.pointer("/documents/0") else {
        return map;
    };
    let scroll_x = doc
        .get("scrollOffsetX")
        .and_then(Value::as_f64)
        .unwrap_or(0.0) as f32;
    let scroll_y = doc
        .get("scrollOffsetY")
        .and_then(Value::as_f64)
        .unwrap_or(0.0) as f32;

    let Some(backend_ids) = doc
        .pointer("/nodes/backendNodeId")
        .and_then(Value::as_array)
    else {
        return map;
    };
    let Some(layout_indices) = doc.pointer("/layout/nodeIndex").and_then(Value::as_array) else {
        return map;
    };
    let Some(layout_bounds) = doc.pointer("/layout/bounds").and_then(Value::as_array) else {
        return map;
    };

    for (idx_val, rect_val) in layout_indices.iter().zip(layout_bounds.iter()) {
        let Some(node_idx) = idx_val.as_u64().map(|n| n as usize) else {
            continue;
        };
        let Some(backend_id) = backend_ids
            .get(node_idx)
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
        else {
            continue;
        };
        let Some(arr) = rect_val.as_array() else {
            continue;
        };
        if arr.len() < 4 {
            continue;
        }
        let x = arr[0].as_f64().unwrap_or(0.0) as f32 - scroll_x;
        let y = arr[1].as_f64().unwrap_or(0.0) as f32 - scroll_y;
        let w = arr[2].as_f64().unwrap_or(0.0) as f32;
        let h = arr[3].as_f64().unwrap_or(0.0) as f32;
        if w > 0.0 && h > 0.0 {
            map.insert(backend_id, Rect::xywh(x, y, w, h));
        }
    }
    map
}

fn ax_str(node: &Value, field: &str) -> String {
    node.pointer(&format!("/{field}/value"))
        .and_then(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.as_f64().map(|n| n.to_string()))
                .or_else(|| v.as_bool().map(|b| b.to_string()))
        })
        .unwrap_or_default()
}

fn is_skippable_wrapper(role: &str, name: &str, description: &str, flags: u16, live: u8) -> bool {
    if live != 0 || (flags & (AX_FLAG_FOCUSABLE | AX_FLAG_FOCUSED | AX_FLAG_MODAL)) != 0 {
        return false;
    }
    if !name.is_empty() || !description.is_empty() {
        return matches!(role, "InlineTextBox");
    }
    matches!(
        role,
        "none"
            | "generic"
            | "GenericContainer"
            | "InlineTextBox"
            | "LineBreak"
            | "LayoutTable"
            | "LayoutTableRow"
            | "LayoutTableCell"
            | "Ignored"
    )
}

/// Converts a CDP `Accessibility.getFullAXTree` response (+ optional `DOMSnapshot` bounds)
/// into a compact, pruned BVS `ServerMessage::AccessibilityTree`.
pub fn parse_cdp_ax_tree(
    ax_response: &Value,
    snapshot_response: Option<&Value>,
    tree_seq: u64,
) -> Option<ServerMessage> {
    let raw_nodes = ax_response.get("nodes").and_then(Value::as_array)?;
    if raw_nodes.is_empty() {
        return None;
    }
    let bounds_map = snapshot_response
        .map(extract_dom_bounds)
        .unwrap_or_default();

    // First pass: record parent links for every raw CDP nodeId so pruned nodes re-parent cleanly.
    let mut raw_parent: HashMap<&str, &str> = HashMap::with_capacity(raw_nodes.len());
    for raw in raw_nodes {
        let Some(id) = raw.get("nodeId").and_then(Value::as_str) else {
            continue;
        };
        if let Some(pid) = raw.get("parentId").and_then(Value::as_str) {
            raw_parent.insert(id, pid);
        }
        if let Some(children) = raw.get("childIds").and_then(Value::as_array) {
            for cid in children.iter().filter_map(Value::as_str) {
                raw_parent.entry(cid).or_insert(id);
            }
        }
    }

    let mut kept_id_map: HashMap<&str, u32> = HashMap::new();
    let mut out_nodes: Vec<AxNode> = Vec::new();
    let mut focused_node_id: u32 = 0;

    for raw in raw_nodes {
        if out_nodes.len() >= MAX_AX_NODES {
            break;
        }
        let Some(raw_id) = raw.get("nodeId").and_then(Value::as_str) else {
            continue;
        };
        let ignored = raw.get("ignored").and_then(Value::as_bool).unwrap_or(false);
        let role = ax_str(raw, "role");
        let is_root = role == "RootWebArea";
        if ignored && !is_root {
            continue;
        }

        let name = ax_str(raw, "name");
        let description = ax_str(raw, "description");
        let value = ax_str(raw, "value");
        let mut flags: u16 = 0;
        let mut heading_level: u8 = 0;
        let mut live: u8 = 0;
        let mut href = String::new();

        if let Some(props) = raw.get("properties").and_then(Value::as_array) {
            for prop in props {
                let Some(pname) = prop.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let pval = prop.pointer("/value/value");
                match pname {
                    "focusable" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_FOCUSABLE;
                    }
                    "focused" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_FOCUSED;
                    }
                    "disabled" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_DISABLED;
                    }
                    "checked" => match pval.and_then(Value::as_str) {
                        Some("true") => flags |= AX_FLAG_CHECKED,
                        Some("mixed") => flags |= AX_FLAG_CHECKED_MIXED,
                        _ => {}
                    },
                    "expanded" => {
                        if let Some(b) = pval.and_then(Value::as_bool) {
                            flags |= AX_FLAG_HAS_EXPANDED;
                            if b {
                                flags |= AX_FLAG_EXPANDED;
                            }
                        }
                    }
                    "selected" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_SELECTED;
                    }
                    "required" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_REQUIRED;
                    }
                    "readonly" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_READONLY;
                    }
                    "multiline" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_MULTILINE;
                    }
                    "pressed" if pval.and_then(Value::as_str) == Some("true") => {
                        flags |= AX_FLAG_PRESSED;
                    }
                    "modal" if pval.and_then(Value::as_bool) == Some(true) => {
                        flags |= AX_FLAG_MODAL;
                    }
                    "level" => {
                        if let Some(lvl) = pval.and_then(Value::as_u64) {
                            heading_level = lvl.min(6) as u8;
                        }
                    }
                    "live" => match pval.and_then(Value::as_str) {
                        Some("polite") => live = 1,
                        Some("assertive") => live = 2,
                        _ => {}
                    },
                    "url" => {
                        if let Some(u) = pval.and_then(Value::as_str) {
                            href = u.to_owned();
                        }
                    }
                    _ => {}
                }
            }
        }

        if !is_root && is_skippable_wrapper(&role, &name, &description, flags, live) {
            continue;
        }
        // Skip empty StaticText nodes (whitespace-only formatting text)
        if role == "StaticText" && name.trim().is_empty() {
            continue;
        }

        // Resolve nearest kept ancestor
        let mut parent_id: u32 = 0;
        if !is_root {
            let mut cur = raw_parent.get(raw_id).copied();
            let mut depth = 0;
            while let Some(pid) = cur {
                if let Some(&mapped) = kept_id_map.get(pid) {
                    parent_id = mapped;
                    break;
                }
                cur = raw_parent.get(pid).copied();
                depth += 1;
                if depth > 64 {
                    break;
                }
            }
        }

        let node_id = (out_nodes.len() as u32) + 1;
        kept_id_map.insert(raw_id, node_id);
        if (flags & AX_FLAG_FOCUSED) != 0 {
            focused_node_id = node_id;
        }

        let backend_dom_node_id = raw
            .get("backendDOMNodeId")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(0);
        let bounds = bounds_map.get(&backend_dom_node_id).copied();

        out_nodes.push(AxNode {
            node_id,
            parent_id,
            backend_dom_node_id,
            role,
            name,
            description,
            value,
            bounds,
            flags,
            heading_level,
            live,
            href,
        });
    }

    if out_nodes.is_empty() {
        return None;
    }

    Some(ServerMessage::AccessibilityTree {
        tree_seq,
        focused_node_id,
        nodes: out_nodes,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn parses_prunes_wrappers_and_maps_viewport_bounds() {
        let ax = json!({
            "nodes": [
                {
                    "nodeId": "1",
                    "ignored": false,
                    "role": { "value": "RootWebArea" },
                    "name": { "value": "Accessible App" },
                    "backendDOMNodeId": 10,
                    "childIds": ["2"]
                },
                {
                    "nodeId": "2",
                    "parentId": "1",
                    "ignored": false,
                    "role": { "value": "generic" },
                    "name": { "value": "" },
                    "backendDOMNodeId": 11,
                    "childIds": ["3", "4", "5"]
                },
                {
                    "nodeId": "3",
                    "parentId": "2",
                    "ignored": false,
                    "role": { "value": "heading" },
                    "name": { "value": "Welcome" },
                    "backendDOMNodeId": 12,
                    "properties": [
                        { "name": "level", "value": { "value": 1 } }
                    ]
                },
                {
                    "nodeId": "4",
                    "parentId": "2",
                    "ignored": false,
                    "role": { "value": "button" },
                    "name": { "value": "Launch" },
                    "backendDOMNodeId": 13,
                    "properties": [
                        { "name": "focusable", "value": { "value": true } },
                        { "name": "focused", "value": { "value": true } },
                        { "name": "expanded", "value": { "value": false } }
                    ]
                },
                {
                    "nodeId": "5",
                    "parentId": "2",
                    "ignored": false,
                    "role": { "value": "status" },
                    "name": { "value": "Saved" },
                    "backendDOMNodeId": 14,
                    "properties": [
                        { "name": "live", "value": { "value": "polite" } }
                    ]
                }
            ]
        });

        let snapshot = json!({
            "documents": [{
                "scrollOffsetX": 0.0,
                "scrollOffsetY": 50.0,
                "nodes": {
                    "backendNodeId": [10, 12, 13]
                },
                "layout": {
                    "nodeIndex": [1, 2],
                    "bounds": [
                        [20.0, 100.0, 300.0, 40.0],
                        [20.0, 160.0, 120.0, 36.0]
                    ]
                }
            }]
        });

        let msg = parse_cdp_ax_tree(&ax, Some(&snapshot), 7).unwrap();
        let ServerMessage::AccessibilityTree {
            tree_seq,
            focused_node_id,
            nodes,
        } = msg
        else {
            panic!("expected AccessibilityTree");
        };

        assert_eq!(tree_seq, 7);
        // Generic wrapper "2" was pruned; 4 semantic nodes remain.
        assert_eq!(nodes.len(), 4);
        assert_eq!(nodes[0].role, "RootWebArea");
        assert_eq!(nodes[1].role, "heading");
        assert_eq!(nodes[1].parent_id, 1); // re-parented past pruned generic wrapper
        assert_eq!(nodes[1].heading_level, 1);
        assert_eq!(nodes[1].bounds, Some(Rect::xywh(20.0, 50.0, 300.0, 40.0)));
        assert_eq!(nodes[2].role, "button");
        assert_eq!(nodes[2].node_id, focused_node_id);
        assert_ne!(nodes[2].flags & AX_FLAG_FOCUSABLE, 0);
        assert_ne!(nodes[2].flags & AX_FLAG_HAS_EXPANDED, 0);
        assert_eq!(nodes[2].flags & AX_FLAG_EXPANDED, 0);
        assert_eq!(nodes[3].role, "status");
        assert_eq!(nodes[3].live, 1);
    }
}
