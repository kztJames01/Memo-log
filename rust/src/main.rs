//! JSON stdin/stdout entrypoint for the memo-log Rust core.
//!
//! The Node side spawns this binary, writes one JSON request to stdin, and
//! reads one JSON response from stdout. Nothing is read from argv, the
//! environment, or the network, which keeps the hot path deterministic and
//! easy to sandbox.

use std::io::{self, Read, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut input = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut input) {
        let payload = serde_json::json!({
            "error": format!("STDIN_ERROR: {error}"),
        });
        let _ = writeln!(io::stdout(), "{payload}");
        return ExitCode::from(2);
    }

    match memolog_core::handle_json(&input) {
        Ok(output) => {
            let mut stdout = io::stdout().lock();
            if let Err(error) = writeln!(stdout, "{output}") {
                let _ = writeln!(io::stderr(), "STDOUT_ERROR: {error}");
                return ExitCode::from(2);
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            let payload = serde_json::json!({ "error": error });
            let _ = writeln!(io::stdout(), "{payload}");
            ExitCode::from(1)
        }
    }
}
