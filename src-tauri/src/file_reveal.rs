use std::path::Path;

#[cfg(target_os = "macos")]
pub(crate) fn reveal_file(path: &Path) -> Result<(), String> {
    let output = std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(path)
        .output()
        .map_err(|error| format!("无法在 Finder 中选中文件：{error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!("无法在 Finder 中选中文件（{}）", output.status))
    }
}

#[cfg(windows)]
pub(crate) fn reveal_file(path: &Path) -> Result<(), String> {
    use windows::{
        core::HSTRING,
        Win32::{
            Foundation::RPC_E_CHANGED_MODE,
            System::Com::{
                CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
            },
            UI::Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName},
        },
    };

    let path = HSTRING::from(path.as_os_str());
    // The Shell calls require COM on this thread. An existing apartment is also valid.
    unsafe {
        let apartment = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        if apartment != RPC_E_CHANGED_MODE {
            apartment
                .ok()
                .map_err(|error| format!("无法初始化文件资源管理器：{error}"))?;
        }

        let mut item = std::ptr::null_mut();
        let selection = SHParseDisplayName(&path, None, &mut item, 0, None)
            // An absolute item ID and an empty selection array select that item in its parent.
            .and_then(|()| SHOpenFolderAndSelectItems(item, None, 0));
        CoTaskMemFree(Some(item.cast()));
        if apartment.is_ok() {
            CoUninitialize();
        }
        selection.map_err(|error| format!("无法在文件资源管理器中选中文件：{error}"))
    }
}
