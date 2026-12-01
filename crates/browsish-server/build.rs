use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn mime_for_path(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("json") | Some("map") => "application/json; charset=utf-8",
        Some("txt") => "text/plain; charset=utf-8",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .collect();
    paths.sort();

    for path in paths {
        if path.is_dir() {
            println!("cargo:rerun-if-changed={}", path.display());
            collect_files(root, &path, out);
        } else if path.is_file() {
            println!("cargo:rerun-if-changed={}", path.display());
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/");
                out.push((rel_str, path));
            }
        }
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=BROWSISH_CLIENT_DIR");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let client_dir = env::var_os("BROWSISH_CLIENT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.join("../../client/dist"));

    println!("cargo:rerun-if-changed={}", client_dir.display());

    let mut files = Vec::new();
    if client_dir.is_dir() {
        let canonical = fs::canonicalize(&client_dir).unwrap_or(client_dir);
        collect_files(&canonical, &canonical, &mut files);
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let dest = out_dir.join("embedded_client.rs");
    let mut f = fs::File::create(&dest).expect("failed to create embedded_client.rs");

    writeln!(
        f,
        "pub const EMBEDDED_CLIENT: &[(&str, &str, &[u8])] = &["
    )
    .unwrap();
    for (rel, abs) in &files {
        let mime = mime_for_path(abs);
        writeln!(
            f,
            "    ({rel:?}, {mime:?}, include_bytes!({:?})),",
            abs.display()
        )
        .unwrap();
    }
    writeln!(f, "];").unwrap();
}
