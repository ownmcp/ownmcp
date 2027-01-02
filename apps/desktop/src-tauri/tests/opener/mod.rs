use std::path::Path;
use std::process::Command;

pub fn opens_with(home: &Path, kind: &str, command: &mut Command) {
    use std::os::unix::fs::PermissionsExt;
    let (program, applications, config) = (home.join("opener"), home.join("data/applications"), home.join("config"));
    for folder in [&applications, &config] {
        std::fs::create_dir_all(folder).expect("a folder of the program");
    }
    std::fs::write(
        &program,
        "#!/bin/sh\n{ echo \"opened=$1\"; env; } > \"$0.part\"\nmv \"$0.part\" \"$0.started\"\n",
    )
    .expect("the program");
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).expect("a program that starts");
    let entry = format!(
        "[Desktop Entry]\nType=Application\nName=Opener\nExec={} %u\nMimeType={kind};\n",
        program.display()
    );
    std::fs::write(applications.join("opener.desktop"), entry).expect("the entry of the program");
    std::fs::write(config.join("mimeapps.list"), format!("[Default Applications]\n{kind}=opener.desktop\n")).expect("the default program");
    command.env("SNAP", "/snap/code/1").env_remove("DBUS_SYSTEM_BUS_ADDRESS");
}

pub fn opened(home: &Path) -> Option<String> {
    std::fs::read_to_string(home.join("opener.started")).ok()
}

pub fn opened_as_the_user_started_ownmcp(started: &str, address: &str) {
    let has = |wanted: &str| started.lines().any(|line| line == wanted);
    assert!(has(&format!("opened={address}")), "the program got another address: {started}");
    assert!(has("SNAP=/snap/code/1"), "the program lost a variable of the user: {started}");
    assert!(!started.contains("DBUS_SYSTEM_BUS_ADDRESS="), "the program got a variable of OwnMCP: {started}");
}
