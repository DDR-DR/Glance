#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureHotkeyAction {
    Start,
    Cancel,
}

pub fn decide_capture_hotkey_action(capture_in_progress: bool) -> CaptureHotkeyAction {
    if capture_in_progress {
        CaptureHotkeyAction::Cancel
    } else {
        CaptureHotkeyAction::Start
    }
}

#[cfg(test)]
mod tests {
    use super::{decide_capture_hotkey_action, CaptureHotkeyAction};

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_capture_shortcuts_match_the_physical_keys() {
        use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

        let translate = "Command+Option+S".parse::<Shortcut>().unwrap();
        let copy = "Command+Option+C".parse::<Shortcut>().unwrap();
        let ctrl = "Control+Option+S".parse::<Shortcut>().unwrap();
        assert!(translate.matches(Modifiers::SUPER | Modifiers::ALT, Code::KeyS));
        assert!(copy.matches(Modifiers::SUPER | Modifiers::ALT, Code::KeyC));
        assert!(ctrl.matches(Modifiers::CONTROL | Modifiers::ALT, Code::KeyS));
        assert_eq!(
            translate,
            "CommandOrControl+Alt+S".parse::<Shortcut>().unwrap()
        );
        assert!("Alt+Super+Ç".parse::<Shortcut>().is_err());
    }

    #[test]
    fn cancels_when_capture_is_already_running() {
        assert_eq!(
            decide_capture_hotkey_action(true),
            CaptureHotkeyAction::Cancel
        );
    }

    #[test]
    fn starts_when_no_capture_is_running() {
        assert_eq!(
            decide_capture_hotkey_action(false),
            CaptureHotkeyAction::Start
        );
    }
}
