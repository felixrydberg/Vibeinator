use commander_protocol::CommanderHelp;

pub fn get_commander_help(topic: Option<&str>) -> CommanderHelp {
    let mut help: CommanderHelp =
        serde_json::from_str(include_str!("help.json")).expect("built-in help");
    if let Some(topic) = topic {
        let prefix = format!("{topic} ");
        help.commands
            .retain(|entry| entry.name == topic || entry.name.starts_with(&prefix));
    }
    help
}
