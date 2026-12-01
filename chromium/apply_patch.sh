#!/usr/bin/env bash
set -euo pipefail

# Applies the minimal surgical browsish patches into Chromium:
#   - cc/browsish/* (per-LayerTree BVS vector capture + Mojo/socket transport)
#   - headless/lib/common/browsish_bvs.mojom (sandbox-safe Mojo BvsSink)
#   - headless/lib/renderer/browsish_renderer_bridge.{h,cc} (per-frame Mojo bind)
#   - headless/lib/browser/browsish_browser_host.{h,cc} (in-proc multi-tab + DevTools)
#   - headless/app/browsish_main.cc + //headless:browsish single-binary target
#
# Idempotent: safe to re-run whenever chromium/browsish_capture/* changes.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

resolve_chromium_dir() {
  if [ -n "${BROWSISH_CHROMIUM_DIR:-}" ]; then
    printf '%s\n' "$BROWSISH_CHROMIUM_DIR"
    return
  fi
  if [ -d "$ROOT/vendor/chromium/src" ]; then
    printf '%s\n' "$ROOT/vendor/chromium"
    return
  fi
  local common_git
  if common_git="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null)"; then
    local main_root
    main_root="$(cd "$ROOT" && cd "$common_git/.." && pwd)"
    if [ -d "$main_root/vendor/chromium/src" ]; then
      printf '%s\n' "$main_root/vendor/chromium"
      return
    fi
  fi
  printf '%s\n' "$ROOT/vendor/chromium"
}

CHROOT="$(resolve_chromium_dir)"
SRC="$CHROOT/src"
CAP_SRC="$ROOT/chromium/browsish_capture"
CAP_DST="$SRC/cc/browsish"

if [ ! -d "$SRC/cc" ]; then
  echo "error: Chromium checkout not found at $SRC (set BROWSISH_CHROMIUM_DIR or run chromium/setup.sh)" >&2
  exit 1
fi

echo "==> Applying browsish patches into $SRC"

mkdir -p "$CAP_DST"
cp "$CAP_SRC"/bvs_writer.h "$CAP_SRC"/bvs_writer.cc \
   "$CAP_SRC"/bvs_sk_canvas.h "$CAP_SRC"/bvs_sk_canvas.cc \
   "$CAP_SRC"/scene_capturer.h "$CAP_SRC"/scene_capturer.cc \
   "$CAP_DST/"

cp "$CAP_SRC"/browsish_bvs.mojom "$SRC/headless/lib/common/browsish_bvs.mojom"
cp "$CAP_SRC"/browsish_ffi.h "$SRC/headless/lib/common/browsish_ffi.h"
cp "$CAP_SRC"/browsish_renderer_bridge.h "$SRC/headless/lib/renderer/browsish_renderer_bridge.h"
cp "$CAP_SRC"/browsish_renderer_bridge.cc "$SRC/headless/lib/renderer/browsish_renderer_bridge.cc"
cp "$CAP_SRC"/browsish_browser_host.h "$SRC/headless/lib/browser/browsish_browser_host.h"
cp "$CAP_SRC"/browsish_browser_host.cc "$SRC/headless/lib/browser/browsish_browser_host.cc"
cp "$CAP_SRC"/browsish_main.cc "$SRC/headless/app/browsish_main.cc"

python3 - "$SRC" <<'PY'
import pathlib, sys

src = pathlib.Path(sys.argv[1])

# 1. Expose read-only browsish_display_list() accessor on cc::RasterSource
rs = src / "cc/raster/raster_source.h"
text = rs.read_text()
if "browsish_display_list()" not in text:
    needle = "  const std::string& debug_name() const { return debug_name_; }"
    assert needle in text, "needle not found in raster_source.h"
    text = text.replace(
        needle,
        needle + "\n  const DisplayItemList* browsish_display_list() const { return display_list_.get(); }",
        1,
    )
    rs.write_text(text)
    print("patched cc/raster/raster_source.h")

# 2. Add cc/browsish/* sources to //cc:cc in cc/BUILD.gn
gn = src / "cc/BUILD.gn"
text = gn.read_text()
if '"browsish/bvs_writer.cc"' not in text:
    needle = '    "trees/layer_tree_host_impl.cc",'
    assert needle in text, "needle not found in cc/BUILD.gn"
    addition = (
        needle + '\n'
        '    "browsish/bvs_sk_canvas.cc",\n'
        '    "browsish/bvs_sk_canvas.h",\n'
        '    "browsish/bvs_writer.cc",\n'
        '    "browsish/bvs_writer.h",\n'
        '    "browsish/scene_capturer.cc",\n'
        '    "browsish/scene_capturer.h",'
    )
    text = text.replace(needle, addition, 1)
    gn.write_text(text)
    print("patched cc/BUILD.gn")

# 3. Call browsish::CaptureActiveTree(*active_tree_, id()) inside LayerTreeHostImpl::GenerateCompositorFrame
lthi = src / "cc/trees/layer_tree_host_impl.cc"
text = lthi.read_text()
if '#include "cc/browsish/scene_capturer.h"' not in text:
    inc_needle = '#include "cc/trees/layer_tree_host_impl.h"'
    assert inc_needle in text, "include needle not found in layer_tree_host_impl.cc"
    text = text.replace(
        inc_needle,
        inc_needle + '\n#include "cc/browsish/scene_capturer.h"',
        1,
    )
old_call = "  if (active_tree_) {\n    browsish::CaptureActiveTree(*active_tree_);\n  }"
new_call = "  if (active_tree_ && !settings_.is_layer_tree_for_ui) {\n    browsish::CaptureActiveTree(*active_tree_, id());\n  }"
if new_call not in text:
    if old_call in text:
        text = text.replace(old_call, new_call, 1)
    else:
        fn_needle = "viz::CompositorFrame LayerTreeHostImpl::GenerateCompositorFrame(\n    FrameData* frame) {\n  CHECK(frame);"
        assert fn_needle in text, "GenerateCompositorFrame needle not found"
        text = text.replace(fn_needle, fn_needle + "\n" + new_call, 1)
    lthi.write_text(text)
    print("patched cc/trees/layer_tree_host_impl.cc")

# 4. Allow headless::BrowsishRendererBridge to read WebFrameWidget::LayerTreeHost()->GetId()
wfw = src / "third_party/blink/public/web/web_frame_widget.h"
text = wfw.read_text()
if "BrowsishRendererBridge" not in text:
    fwd_needle = "namespace viz {"
    assert fwd_needle in text, "fwd needle not found in web_frame_widget.h"
    text = text.replace(
        fwd_needle,
        "namespace headless {\nclass BrowsishRendererBridge;\n}  // namespace headless\n\n" + fwd_needle,
        1,
    )
    friend_needle = "  friend class GpuBenchmarkingContext;"
    assert friend_needle in text, "friend needle not found in web_frame_widget.h"
    text = text.replace(
        friend_needle,
        friend_needle + "\n  friend class ::headless::BrowsishRendererBridge;",
        1,
    )
    wfw.write_text(text)
    print("patched third_party/blink/public/web/web_frame_widget.h")

# 5. Hook HeadlessContentRendererClient::RenderFrameCreated -> BrowsishRendererBridge::AttachToFrame
hcrc = src / "headless/lib/renderer/headless_content_renderer_client.cc"
text = hcrc.read_text()
if "BrowsishRendererBridge::AttachToFrame" not in text:
    inc_needle = '#include "headless/lib/renderer/headless_content_renderer_client.h"'
    assert inc_needle in text, "include needle not found in headless_content_renderer_client.cc"
    text = text.replace(
        inc_needle,
        inc_needle + '\n#include "headless/lib/renderer/browsish_renderer_bridge.h"',
        1,
    )
    fn_needle = "void HeadlessContentRendererClient::RenderFrameCreated(\n    content::RenderFrame* render_frame) {"
    assert fn_needle in text, "RenderFrameCreated needle not found"
    text = text.replace(
        fn_needle,
        fn_needle + "\n  BrowsishRendererBridge::AttachToFrame(render_frame);",
        1,
    )
    hcrc.write_text(text)
    print("patched headless/lib/renderer/headless_content_renderer_client.cc")

# 6. Hook HeadlessContentBrowserClient:
#    - RegisterBrowserInterfaceBindersForFrame -> headless::mojom::BrowsishBvsSink
#    - AppendExtraCommandLineSwitches -> propagate --browsish-inproc to sandboxed renderers
hcbc = src / "headless/lib/browser/headless_content_browser_client.cc"
text = hcbc.read_text()
hcbc_changed = False
if '#include "headless/lib/browser/browsish_browser_host.h"' not in text:
    inc_needle = '#include "headless/lib/browser/headless_content_browser_client.h"'
    assert inc_needle in text, "include needle not found in headless_content_browser_client.cc"
    text = text.replace(
        inc_needle,
        inc_needle
        + '\n#include "headless/lib/browser/browsish_browser_host.h"'
        + '\n#include "headless/lib/common/browsish_bvs.mojom.h"',
        1,
    )
    hcbc_changed = True
if "mojom::BrowsishBvsSink" not in text:
    binder_needle = "  map->Add<blink::mojom::BadgeService>(base::BindRepeating(\n      &HeadlessContentBrowserClient::BindBadgeService, base::Unretained(this)));"
    assert binder_needle in text, "binder needle not found in headless_content_browser_client.cc"
    text = text.replace(
        binder_needle,
        binder_needle
        + "\n  map->Add<mojom::BrowsishBvsSink>(base::BindRepeating(\n"
        + "      [](content::RenderFrameHost* rfh,\n"
        + "         mojo::PendingReceiver<mojom::BrowsishBvsSink> receiver) {\n"
        + "        BrowsishBrowserHost::Get().BindBvsSink(rfh, std::move(receiver));\n"
        + "      }));",
        1,
    )
    hcbc_changed = True
if '"browsish-inproc"' not in text:
    sw_needle = "  if (process_type == ::switches::kRendererProcess) {"
    assert sw_needle in text, "renderer switch needle not found in headless_content_browser_client.cc"
    text = text.replace(
        sw_needle,
        sw_needle
        + '\n    if (old_command_line.HasSwitch("browsish-inproc")) {\n'
        + '      command_line->AppendSwitch("browsish-inproc");\n'
        + "    }",
        1,
    )
    hcbc_changed = True
if hcbc_changed:
    hcbc.write_text(text)
    print("patched headless/lib/browser/headless_content_browser_client.cc")

# 7. Declare browsish_server_obj GN arg in headless/headless.gni
hgni = src / "headless/headless.gni"
text = hgni.read_text()
if "browsish_server_obj" not in text:
    needle = "  headless_use_prefs = true"
    assert needle in text, "needle not found in headless/headless.gni"
    text = text.replace(
        needle,
        needle + '\n\n  # Optional localized browsish-server object file for single-binary `//headless:browsish`.\n  browsish_server_obj = ""',
        1,
    )
    hgni.write_text(text)
    print("patched headless/headless.gni")

# 8. Wire mojom("browsish_mojom"), renderer bridge, browser host, and executable("browsish") in headless/BUILD.gn
hgn = src / "headless/BUILD.gn"
text = hgn.read_text()
hgn_changed = False

if 'mojom("browsish_mojom")' not in text:
    needle = 'source_set("headless_renderer") {'
    assert needle in text, "headless_renderer needle not found in headless/BUILD.gn"
    mojom_block = '''mojom("browsish_mojom") {
  sources = [ "lib/common/browsish_bvs.mojom" ]
  public_deps = [ "//mojo/public/mojom/base" ]
}

'''
    text = text.replace(needle, mojom_block + needle, 1)
    hgn_changed = True

if '"lib/renderer/browsish_renderer_bridge.cc"' not in text:
    needle = '    "lib/renderer/headless_content_renderer_client.h",'
    assert needle in text, "renderer sources needle not found in headless/BUILD.gn"
    text = text.replace(
        needle,
        needle
        + '\n    "lib/renderer/browsish_renderer_bridge.cc",'
        + '\n    "lib/renderer/browsish_renderer_bridge.h",',
        1,
    )
    dep_needle = '    "//content/public/common",\n    "//gin",'
    assert dep_needle in text, "renderer deps needle not found in headless/BUILD.gn"
    text = text.replace(
        dep_needle,
        '    ":browsish_mojom",\n    "//cc",\n' + dep_needle,
        1,
    )
    hgn_changed = True

if '"lib/browser/browsish_browser_host.cc"' not in text:
    needle = '    "lib/browser/headless_content_browser_client.h",'
    assert needle in text, "browser sources needle not found in headless/BUILD.gn"
    text = text.replace(
        needle,
        needle
        + '\n    "lib/browser/browsish_browser_host.cc",'
        + '\n    "lib/browser/browsish_browser_host.h",'
        + '\n    "lib/common/browsish_ffi.h",',
        1,
    )
    bdep_needle = '    ":backend_cdp_bindings",\n    ":headless_common",'
    assert bdep_needle in text, "browser deps needle not found in headless/BUILD.gn"
    text = text.replace(
        bdep_needle,
        '    ":browsish_mojom",\n' + bdep_needle,
        1,
    )
    hgn_changed = True

if 'executable("browsish")' not in text:
    target_block = '''

if (browsish_server_obj != "") {
  executable("browsish") {
    configs -= [ "//build/config/compiler:thinlto_optimize_default" ]
    configs += [ "//build/config/compiler:thinlto_optimize_max" ]

    sources = [
      "app/browsish_main.cc",
      "app/headless_shell.cc",
      "public/headless_shell.h",
    ]
    defines = []

    deps = [
      ":headless_shell_lib",
      "//build:branding_buildflags",
      "//components/os_crypt/common:switches",
      "//components/version_info",
      "//content/public/app",
      "//content/public/common",
    ]

    if (proprietary_codecs) {
      deps += [ ":generate_headless_shell_license_file" ]
    }

    if (!headless_use_embedded_resources) {
      data = [
        "$root_out_dir/headless_lib_data.pak",
        "$root_out_dir/headless_lib_strings.pak",
      ]
    }

    if (is_win) {
      deps += [
        "//build/win:default_exe_manifest",
        "//components/crash/core/app:run_as_crashpad_handler",
        "//content:sandbox_helper_win",
        "//sandbox/win:common",
      ]
      configs += [ "//build/config/win:delayloads" ]
    }

    if (is_mac) {
      deps += [ "//sandbox/mac:seatbelt" ]
    }

    if (bundle_hyphen_data) {
      deps += [ "//third_party/hyphenation-patterns:bundle_hyphen_data" ]
    }

    if (headless_enable_commands) {
      deps += [
        "//components/headless/command_handler",
        "//components/headless/command_handler:switches",
      ]
    }

    if (!is_fuchsia) {
      deps += [ "//components/crash/core/app" ]
    }

    inputs = [ browsish_server_obj ]
    ldflags = [ rebase_path(browsish_server_obj, root_build_dir) ]

    configs += [ ":headless_defines_config" ]
  }
}
'''
    text = text + target_block
    hgn_changed = True

if hgn_changed:
    hgn.write_text(text)
    print("patched headless/BUILD.gn")
PY

echo "==> browsish Chromium hook applied cleanly."
