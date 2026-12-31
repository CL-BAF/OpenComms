use std::{env, fs::OpenOptions, io::Write};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    assert_eq!(args.len(), 5);
    assert_eq!(args[0], "queue");
    assert_eq!(args[1], "--thread");
    assert_eq!(args[3], "--message");
    assert!(args[4].starts_with("OpenComms inbox notification."));
    assert!(!args[4].contains("OpenComms check "));
    assert!(!args[4].contains("OpenComms reply "));
    assert!(!args[4].contains('\n'));
    assert!(env::var_os("OC_FIXTURE_CANARY").is_none());
    assert!(env::var_os("CODEX_THREAD_ID").is_none());
    let dir = env::current_dir().unwrap();
    assert!(dir
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("cross-sdk-"));
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("fixture-notifications.txt"))
        .unwrap();
    writeln!(f, "{}\t{}", args[2], args[4]).unwrap();
}
