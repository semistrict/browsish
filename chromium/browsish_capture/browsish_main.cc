#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

// In-process single-binary entrypoint for `browsish`.
//
// Execution modes:
//  1. Chromium child process (`--type=renderer`, `--type=utility`, etc.):
//     Initializes the OS sandbox (macOS Seatbelt / Linux seccomp / Windows) and
//     runs `headless::HeadlessShellMain`.
//  2. Standalone CLI mode (`--help`, `-h`, `--synthetic`, `--chromium-bin`):
//     Runs `browsish_server_main` directly without booting Chromium.
//  3. Default in-process server mode:
//     Boots Chromium's `HeadlessBrowserImpl` on the main thread (sandbox ON by
//     default!), attaches `BrowsishBrowserHost` (in-process DevToolsAgentHost +
//     sandbox-safe Mojo `BrowsishBvsSink`), and starts the embedded Rust Axum
//     server on a background thread via `browsish_inproc_start`.

#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include "base/command_line.h"
#include "base/functional/bind.h"
#include "build/build_config.h"
#if !BUILDFLAG(IS_WIN)
#include <stdlib.h>
#endif
#include "components/os_crypt/common/os_crypt_switches.h"
#include "content/public/app/content_main.h"
#include "content/public/common/content_switches.h"
#include "headless/lib/browser/browsish_browser_host.h"
#include "headless/lib/browser/headless_browser_impl.h"
#include "headless/lib/common/browsish_ffi.h"
#include "headless/lib/headless_content_main_delegate.h"
#include "headless/public/headless_shell.h"

#if BUILDFLAG(IS_WIN)
#include "components/crash/core/app/crash_switches.h"
#include "content/public/app/sandbox_helper_win.h"
#include "sandbox/win/src/sandbox_types.h"  // nogncheck
#elif BUILDFLAG(IS_MAC)
#include "base/check.h"
#include "sandbox/mac/seatbelt_exec.h"
#endif

namespace {

bool IsChildProcessArgv(int argc, const char** argv) {
  for (int i = 1; i < argc; ++i) {
    if (std::strncmp(argv[i], "--type=", 7) == 0 ||
        std::strcmp(argv[i], "--type") == 0 ||
        std::strcmp(argv[i], "--browsish-chromium") == 0) {
      return true;
    }
  }
  return false;
}

bool IsStandaloneRustCliArgv(int argc, const char** argv) {
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--help") == 0 ||
        std::strcmp(argv[i], "-h") == 0 ||
        std::strcmp(argv[i], "--version") == 0 ||
        std::strcmp(argv[i], "-V") == 0 ||
        std::strcmp(argv[i], "--synthetic") == 0 ||
        std::strcmp(argv[i], "--chromium-bin") == 0 ||
        std::strncmp(argv[i], "--chromium-bin=", 15) == 0) {
      return true;
    }
  }
  return false;
}

}  // namespace

int main(int argc, const char** argv) {
  // 1. Chromium child process (sandboxed renderer / network / crashpad) or
  //    explicit `--browsish-chromium` fallback.
  if (IsChildProcessArgv(argc, argv)) {
    std::vector<const char*> filtered_argv;
    filtered_argv.reserve(static_cast<size_t>(argc) + 1);
    for (int i = 0; i < argc; ++i) {
      if (std::strcmp(argv[i], "--browsish-chromium") == 0) {
        continue;
      }
      filtered_argv.push_back(argv[i]);
    }
    filtered_argv.push_back(nullptr);

    const int ch_argc = static_cast<int>(filtered_argv.size()) - 1;
    const char** ch_argv = filtered_argv.data();

    content::ContentMainParams params(nullptr);
#if BUILDFLAG(IS_WIN)
    base::CommandLine::Init(0, nullptr);
    const auto& command_line = *base::CommandLine::ForCurrentProcess();
    sandbox::SandboxInterfaceInfo sandbox_info = {nullptr};
    if (command_line.GetSwitchValueASCII(switches::kProcessType) !=
        crash_reporter::switches::kCrashpadHandler) {
      content::InitializeSandboxInfo(&sandbox_info);
    }
    params.sandbox_info = &sandbox_info;
#elif !BUILDFLAG(IS_ANDROID)
    params.argc = ch_argc;
    params.argv = ch_argv;
#if BUILDFLAG(IS_MAC)
    sandbox::SeatbeltExecServer::CreateFromArgumentsResult seatbelt =
        sandbox::SeatbeltExecServer::CreateFromArguments(
            ch_argv[0], ch_argc, const_cast<char**>(ch_argv));
    if (seatbelt.sandbox_required) {
      CHECK(seatbelt.server->InitializeSandbox());
    }
#endif  // BUILDFLAG(IS_MAC)
#endif  // BUILDFLAG(IS_WIN)
    return headless::HeadlessShellMain(std::move(params));
  }

  // 2. CLI help, synthetic mode, or explicit external --chromium-bin mode.
  if (IsStandaloneRustCliArgv(argc, argv)) {
    return browsish_server_main(argc, argv);
  }

  // 3. Default: In-process Chromium browser host + embedded Rust BVS server.
  //    Sandbox stays ENABLED unless the user explicitly passes `--no-sandbox`.
  //    Skip remote software tile rasterization by default unless
  //    BROWSISH_ENABLE_RASTER=1 is set (e.g. for /api/reference.png / fidelity).
#if !BUILDFLAG(IS_WIN)
  const char* enable_raster = std::getenv("BROWSISH_ENABLE_RASTER");
  if (!enable_raster || std::strcmp(enable_raster, "1") != 0) {
    ::setenv("BROWSISH_SKIP_RASTER", "1", 0);
  }
#endif
  std::vector<std::string> orig_args;
  std::vector<const char*> rust_argv;
  orig_args.reserve(static_cast<size_t>(argc));
  rust_argv.reserve(static_cast<size_t>(argc) + 1);

  bool user_no_sandbox = false;
  std::string user_data_dir;
  for (int i = 0; i < argc; ++i) {
    if (i > 0 && std::strcmp(argv[i], "--no-sandbox") == 0) {
      user_no_sandbox = true;
      continue;  // forward to Chromium, not clap
    }
    if (i > 0 && std::strcmp(argv[i], "--user-data-dir") == 0 && i + 1 < argc) {
      user_data_dir = argv[i + 1];
    } else if (i > 0 && std::strncmp(argv[i], "--user-data-dir=", 16) == 0) {
      user_data_dir = argv[i] + 16;
    }
    orig_args.emplace_back(argv[i]);
    rust_argv.push_back(orig_args.back().c_str());
  }
  rust_argv.push_back(nullptr);

  std::vector<std::string> chromium_args;
  chromium_args.emplace_back(argc > 0 ? argv[0] : "browsish");
  chromium_args.emplace_back("--browsish-inproc");
  chromium_args.emplace_back("--disable-gpu");
  chromium_args.emplace_back("--disable-dev-shm-usage");
  chromium_args.emplace_back("--disable-audio-output");
  chromium_args.emplace_back("--disable-lcd-text");
  chromium_args.emplace_back("--enable-prefer-compositing-to-lcd-text");
  if (user_no_sandbox) {
    chromium_args.emplace_back("--no-sandbox");
  }
  if (!user_data_dir.empty()) {
    chromium_args.emplace_back("--user-data-dir=" + user_data_dir);
  }
  const char* offline_env = std::getenv("BROWSISH_OFFLINE");
  if (offline_env && std::strcmp(offline_env, "1") == 0) {
    chromium_args.emplace_back(
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost");
  }

  std::vector<const char*> chromium_argv;
  chromium_argv.reserve(chromium_args.size() + 1);
  for (const auto& s : chromium_args) {
    chromium_argv.push_back(s.c_str());
  }
  chromium_argv.push_back(nullptr);

  const int ch_argc = static_cast<int>(chromium_args.size());
  const char** ch_argv = chromium_argv.data();

  content::ContentMainParams params(nullptr);
#if BUILDFLAG(IS_WIN)
  base::CommandLine::Init(0, nullptr);
  sandbox::SandboxInterfaceInfo sandbox_info = {nullptr};
  content::InitializeSandboxInfo(&sandbox_info);
  params.sandbox_info = &sandbox_info;
#elif !BUILDFLAG(IS_ANDROID)
  base::CommandLine::Init(ch_argc, ch_argv);
  params.argc = ch_argc;
  params.argv = ch_argv;
#endif

#if BUILDFLAG(IS_MAC)
  base::CommandLine::ForCurrentProcess()->AppendSwitch(
      os_crypt::switches::kUseMockKeychain);
#endif

  int rust_exit_code = 0;
  const int rust_argc = static_cast<int>(rust_argv.size()) - 1;
  const char** rust_argv_ptr = rust_argv.data();

  auto on_browser_start = base::BindOnce(
      [](int r_argc, const char** r_argv, int* out_rc,
         headless::HeadlessBrowser* browser) {
        BrowsishRustCallbacks rust_cbs{};
        rust_cbs.on_bvs_envelope = &browsish_inproc_on_bvs_envelope;
        rust_cbs.on_cdp_message = &browsish_inproc_on_cdp_message;
        rust_cbs.on_tab_closed = &browsish_inproc_on_tab_closed;
        rust_cbs.on_host_event = &browsish_inproc_on_host_event;

        auto& host = headless::BrowsishBrowserHost::Get();
        host.SetRustCallbacks(rust_cbs);
        host.Initialize(browser);

        BrowsishHostCallbacks host_cbs = host.MakeHostCallbacks();
        int rc = browsish_inproc_start(r_argc, r_argv, &host_cbs);
        if (rc != 0) {
          *out_rc = rc;
          host.RequestShutdown();
        }
      },
      rust_argc, rust_argv_ptr, &rust_exit_code);

  auto browser =
      std::make_unique<headless::HeadlessBrowserImpl>(std::move(on_browser_start));
  headless::HeadlessContentMainDelegate delegate(std::move(browser));
  params.delegate = &delegate;

  int content_rc = content::ContentMain(std::move(params));
  return rust_exit_code != 0 ? rust_exit_code : content_rc;
}
