fn main() {
    let code = browsish_server::run_from_args(std::env::args_os(), false);
    if code != 0 {
        std::process::exit(code);
    }
}
