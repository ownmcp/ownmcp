use std::os::windows::io::AsRawHandle;
use tokio::net::windows::named_pipe::NamedPipeClient;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{GetTokenInformation, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER, TokenUser};
use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn text_of(sid: PSID) -> Option<String> {
    let mut text = std::ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return None;
    }
    let length = (0..).take_while(|&index| unsafe { *text.add(index) } != 0).count();
    let sid = String::from_utf16(unsafe { std::slice::from_raw_parts(text, length) }).ok();
    unsafe { LocalFree(text.cast()) };
    sid
}

fn user_of(process: HANDLE) -> Option<String> {
    let mut token = std::ptr::null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let token = Handle(token);
    let mut buffer = [0u64; 64];
    let mut needed = 0;
    let size = std::mem::size_of_val(&buffer) as u32;
    if unsafe { GetTokenInformation(token.0, TokenUser, buffer.as_mut_ptr().cast(), size, &mut needed) } == 0 {
        return None;
    }
    text_of(unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid })
}

pub fn current_user() -> Option<String> {
    user_of(unsafe { GetCurrentProcess() })
}

fn server_of(pipe: HANDLE) -> Option<String> {
    let mut pid = 0;
    if unsafe { GetNamedPipeServerProcessId(pipe, &mut pid) } == 0 {
        return None;
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let process = Handle(process);
    user_of(process.0)
}

fn owner_of(pipe: HANDLE) -> Option<String> {
    let mut owner: PSID = std::ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let none = std::ptr::null_mut();
    if unsafe {
        GetSecurityInfo(
            pipe,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            none,
            none.cast(),
            none.cast(),
            &mut descriptor,
        )
    } != 0
    {
        return None;
    }
    let sid = text_of(owner);
    unsafe { LocalFree(descriptor) };
    sid
}

pub fn ours(endpoint: &str, pipe: &NamedPipeClient) -> bool {
    let handle = pipe.as_raw_handle();
    current_user().is_some_and(|user| ownmcp_supervisor::pipe_belongs_to(&user, endpoint, server_of(handle).as_deref(), owner_of(handle).as_deref()))
}
