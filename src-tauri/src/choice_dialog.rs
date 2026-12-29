// ── Системное окно с кнопками-вариантами ────────────────────────────────────
//
// Нужно до появления окна программы (база не найдена при запуске), когда
// показать что-то в WebView ещё нельзя. TaskDialogIndirect есть только в
// comctl32 версии 6 — её подключает манифест exe. Функция берётся во время
// работы, а не связыванием: у exe тестов манифеста нет, и он не запустился бы.

type Handle = isize;

#[repr(C, packed(1))]
struct Button { id: i32, text: *const u16 }

/// TASKDIALOGCONFIG (commctrl.h, выравнивание 1).
#[repr(C, packed(1))]
struct Config {
    size: u32, parent: Handle, instance: Handle, flags: u32, common_buttons: u32,
    title: *const u16, icon: *const u16, main: *const u16, content: *const u16,
    button_count: u32, buttons: *const Button, default_button: i32,
    radio_count: u32, radios: *const Button, default_radio: i32,
    verification: *const u16, expanded: *const u16, expanded_control: *const u16, collapsed_control: *const u16,
    footer_icon: *const u16, footer: *const u16,
    callback: isize, callback_data: isize, width: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn LoadLibraryW(name: *const u16) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> *const std::ffi::c_void;
}

const ALLOW_CANCEL: u32 = 0x0008;
const COMMAND_LINKS: u32 = 0x0010;
const SIZE_TO_CONTENT: u32 = 0x0100_0000;
const WARNING_ICON: *const u16 = 0xFFFF as *const u16;
const FIRST_ID: i32 = 100;

fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

/// Показать окно и дождаться ответа: `Ok(Some(номер кнопки))`, `Ok(None)` —
/// закрыли крестиком или Esc, `Err` — такого окна в системе нет.
pub fn choose(title: &str, main: &str, content: &str, options: &[String]) -> Result<Option<usize>, String> {
    let texts: Vec<Vec<u16>> = options.iter().map(|o| wide(o)).collect();
    let buttons: Vec<Button> = texts.iter().enumerate()
        .map(|(i, t)| Button { id: FIRST_ID + i as i32, text: t.as_ptr() }).collect();
    let (title, main, content) = (wide(title), wide(main), wide(content));
    let null = std::ptr::null();
    let cfg = Config {
        size: std::mem::size_of::<Config>() as u32, parent: 0, instance: 0,
        flags: ALLOW_CANCEL | COMMAND_LINKS | SIZE_TO_CONTENT, common_buttons: 0,
        title: title.as_ptr(), icon: WARNING_ICON, main: main.as_ptr(), content: content.as_ptr(),
        button_count: buttons.len() as u32, buttons: buttons.as_ptr(), default_button: FIRST_ID,
        radio_count: 0, radios: std::ptr::null(), default_radio: 0,
        verification: null, expanded: null, expanded_control: null, collapsed_control: null,
        footer_icon: null, footer: null, callback: 0, callback_data: 0, width: 0,
    };
    type TaskDialogIndirect = unsafe extern "system" fn(*const Config, *mut i32, *mut i32, *mut i32) -> i32;
    let mut pressed = 0;
    // SAFETY: строки и кнопки живут до конца функции; подпись — из commctrl.h.
    let hr = unsafe {
        let lib = LoadLibraryW(wide("comctl32.dll").as_ptr());
        let f = if lib == 0 { null.cast() } else { GetProcAddress(lib, b"TaskDialogIndirect\0".as_ptr()) };
        if f.is_null() { return Err("TaskDialogIndirect not found".into()); }
        let f: TaskDialogIndirect = std::mem::transmute(f);
        f(&cfg, &mut pressed, std::ptr::null_mut(), std::ptr::null_mut())
    };
    if hr < 0 { return Err(format!("TaskDialogIndirect: 0x{hr:08X}")); }
    let index = pressed - FIRST_ID;
    Ok((0..options.len() as i32).contains(&index).then_some(index as usize))
}

#[cfg(test)]
mod tests {
    /// Размеры из commctrl.h для x64: с другими окно не откроется вовсе.
    #[test]
    #[cfg(target_pointer_width = "64")]
    fn struct_sizes_match_windows() {
        assert_eq!(std::mem::size_of::<super::Config>(), 160);
        assert_eq!(std::mem::size_of::<super::Button>(), 12);
    }
}
