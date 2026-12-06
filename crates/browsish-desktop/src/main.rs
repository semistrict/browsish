use clap::Parser;

#[derive(Debug, Parser)]
#[command(
    name = "Browsish",
    about = "Native macOS Metal + AppKit desktop browser for Browsish"
)]
struct Cli {
    /// Remote browsish host or capability link (defaults to https://browsish.semistrict.com)
    remote: Option<String>,

    /// Optional initial webpage URL to navigate to after connecting
    #[arg(long)]
    url: Option<String>,

    /// Show the Metal performance HUD overlay on startup (toggle anytime with Option+Cmd+I)
    #[arg(long)]
    hud: bool,

    /// Print macOS browser entitlements, passkey backend, and discovered password-manager hosts as JSON and exit
    #[arg(long)]
    probe_entitlements: bool,
}

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();

    if cli.probe_entitlements {
        let snap = browsish_desktop::bridge::DeviceBridgeSnapshot::probe_initial();
        println!(
            "{}",
            serde_json::to_string_pretty(&snap).unwrap_or_else(|_| "{}".into())
        );
        return;
    }

    #[cfg(target_os = "macos")]
    {
        let remote_url = cli.remote.or_else(|| {
            std::env::var("BROWSISH_REMOTE")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });
        let opts = browsish_desktop::macos::LaunchOptions {
            remote_url,
            initial_page_url: cli.url,
            show_hud: cli.hud,
        };
        if let Err(err) = browsish_desktop::macos::run(opts) {
            eprintln!("browsish-desktop error: {err}");
            std::process::exit(1);
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = cli;
        eprintln!("browsish-desktop currently targets macOS (Metal + AppKit) only.");
        std::process::exit(1);
    }
}
