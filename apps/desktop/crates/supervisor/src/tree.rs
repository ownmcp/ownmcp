use std::process::{Child, ChildStdin, ChildStdout, Command};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(20);

const ABANDONED_WITHIN: Duration = Duration::from_secs(5);

trait Clock {
    fn now(&self) -> Instant;
    fn pause(&self);
}

struct Wall;

impl Clock for Wall {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn pause(&self) {
        std::thread::sleep(POLL);
    }
}

fn until(clock: &impl Clock, deadline: Instant, mut done: impl FnMut() -> std::io::Result<bool>, outlived: &str) -> std::io::Result<()> {
    while !done()? {
        if clock.now() >= deadline {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, outlived));
        }
        clock.pause();
    }
    Ok(())
}

fn settle(
    clock: &impl Clock,
    deadline: Instant,
    stopped: std::io::Result<()>,
    reaped: impl FnMut() -> std::io::Result<bool>,
    exited: impl FnOnce(),
    emptied: impl FnMut() -> std::io::Result<bool>,
) -> std::io::Result<()> {
    until(clock, deadline, reaped, "the engine outlived its end")?;
    exited();
    stopped?;
    until(clock, deadline, emptied, "a process of the engine's tree outlived its end")
}

pub struct Tree {
    child: Child,
    group: Group,
    open: bool,
}

impl Tree {
    pub fn spawn(command: &mut Command) -> std::io::Result<Tree> {
        let group = Group::new()?;
        let child = Group::spawn(command)?;
        let tree = Tree { child, group, open: true };
        tree.group.adopt(&tree.child)?;
        Ok(tree)
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub fn stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    pub fn stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    pub fn exited(&mut self) -> bool {
        self.group.exited(&mut self.child)
    }

    pub fn exited_by(&mut self, deadline: Instant) -> bool {
        until(&Wall, deadline, || Ok(self.exited()), "the engine outlived its stop").is_ok()
    }

    pub fn retire(&mut self, deadline: Instant, exited: impl FnOnce()) -> std::io::Result<()> {
        if !self.open {
            return Ok(());
        }
        let leader = self.child.id();
        let stopped = self.group.signal(leader);
        let _ = self.child.kill();
        let Tree { child, group, .. } = self;
        settle(
            &Wall,
            deadline,
            stopped,
            || child.try_wait().map(|status| status.is_some()),
            exited,
            || group.empty(leader),
        )?;
        self.open = false;
        Ok(())
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        let _ = self.retire(Instant::now() + ABANDONED_WITHIN, || {});
    }
}

#[cfg(unix)]
mod posix {
    use rustix::io::Errno;
    use rustix::process::{Pid, Signal, WaitId, WaitIdOptions, kill_process_group, test_kill_process_group, waitid};
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};

    pub struct Group;

    fn pid(leader: u32) -> std::io::Result<Pid> {
        i32::try_from(leader)
            .ok()
            .and_then(Pid::from_raw)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "the engine has no process id"))
    }

    impl Group {
        pub fn new() -> std::io::Result<Group> {
            Ok(Group)
        }

        pub fn spawn(command: &mut Command) -> std::io::Result<Child> {
            let (ours, theirs) = UnixStream::pair()?;
            let spawned = command.process_group(0).stdin(OwnedFd::from(theirs)).spawn();
            command.stdin(Stdio::null());
            let mut child = spawned?;
            child.stdin = Some(OwnedFd::from(ours).into());
            Ok(child)
        }

        pub fn adopt(&self, _child: &Child) -> std::io::Result<()> {
            Ok(())
        }

        pub fn exited(&self, child: &mut Child) -> bool {
            matches!(
                waitid(
                    WaitId::Pid(Pid::from_child(child)),
                    WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT
                ),
                Ok(Some(_))
            )
        }

        pub fn signal(&self, leader: u32) -> std::io::Result<()> {
            match kill_process_group(pid(leader)?, Signal::KILL) {
                Ok(()) | Err(Errno::SRCH | Errno::PERM) => Ok(()),
                Err(error) => Err(error.into()),
            }
        }

        pub fn empty(&self, leader: u32) -> std::io::Result<bool> {
            match test_kill_process_group(pid(leader)?) {
                Ok(()) | Err(Errno::PERM) => Ok(false),
                Err(Errno::SRCH) => Ok(true),
                Err(error) => Err(error.into()),
            }
        }
    }
}

#[cfg(windows)]
mod windows {
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

    pub struct Group(HANDLE);

    unsafe impl Send for Group {}

    struct Owned(HANDLE);

    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    fn resume(pid: u32) -> std::io::Result<()> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let snapshot = Owned(snapshot);
        let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
        entry.dwSize = size_of::<THREADENTRY32>();
        let mut more = unsafe { Thread32First(snapshot.0, &mut entry) } != 0;
        let mut resumed = false;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
                if thread.is_null() {
                    return Err(std::io::Error::last_os_error());
                }
                let thread = Owned(thread);
                if unsafe { ResumeThread(thread.0) } == u32::MAX {
                    return Err(std::io::Error::last_os_error());
                }
                resumed = true;
            }
            more = unsafe { Thread32Next(snapshot.0, &mut entry) } != 0;
        }
        if resumed {
            Ok(())
        } else {
            Err(std::io::Error::new(std::io::ErrorKind::NotFound, "the engine has no thread to resume"))
        }
    }

    fn checked(result: i32) -> std::io::Result<()> {
        if result == 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
    }

    fn size_of<T>() -> u32 {
        u32::try_from(std::mem::size_of::<T>()).unwrap_or(u32::MAX)
    }

    impl Group {
        pub fn new() -> std::io::Result<Group> {
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let group = Group(job);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            checked(unsafe {
                SetInformationJobObject(
                    group.0,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(),
                )
            })?;
            Ok(group)
        }

        pub fn spawn(command: &mut Command) -> std::io::Result<Child> {
            command.stdin(Stdio::piped()).creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED).spawn()
        }

        pub fn adopt(&self, child: &Child) -> std::io::Result<()> {
            checked(unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) })?;
            resume(child.id())
        }

        pub fn exited(&self, child: &mut Child) -> bool {
            matches!(child.try_wait(), Ok(Some(_)))
        }

        pub fn signal(&self, _leader: u32) -> std::io::Result<()> {
            checked(unsafe { TerminateJobObject(self.0, 1) })
        }

        pub fn empty(&self, _leader: u32) -> std::io::Result<bool> {
            let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
            checked(unsafe {
                QueryInformationJobObject(
                    self.0,
                    JobObjectBasicAccountingInformation,
                    (&raw mut accounting).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>(),
                    std::ptr::null_mut(),
                )
            })?;
            Ok(accounting.ActiveProcesses == 0)
        }
    }

    impl Drop for Group {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }
}

#[cfg(unix)]
use posix::Group;
#[cfg(windows)]
use windows::Group;

#[cfg(test)]
mod tests {
    use super::{Clock, POLL, settle};
    use std::cell::Cell;
    use std::io::{Error, ErrorKind};
    use std::time::{Duration, Instant};

    const WITHIN: Duration = Duration::from_secs(5);

    struct Ticks {
        start: Instant,
        now: Cell<Instant>,
    }

    impl Ticks {
        fn new() -> Ticks {
            let start = Instant::now();
            Ticks { start, now: Cell::new(start) }
        }

        fn passed(&self) -> Duration {
            self.now.get() - self.start
        }

        fn after(&self, delay: Duration) -> impl FnMut() -> std::io::Result<bool> {
            move || Ok(self.passed() >= delay)
        }
    }

    impl Clock for Ticks {
        fn now(&self) -> Instant {
            self.now.get()
        }

        fn pause(&self) {
            self.now.set(self.now.get() + POLL);
        }
    }

    fn never() -> impl FnMut() -> std::io::Result<bool> {
        || Ok(false)
    }

    fn kind(result: std::io::Result<()>) -> Option<ErrorKind> {
        result.err().map(|error| error.kind())
    }

    #[test]
    fn an_empty_tree_whose_leader_is_never_reaped_fails_the_end_at_the_deadline() {
        let clock = Ticks::new();
        let ended = settle(&clock, clock.now() + WITHIN, Ok(()), never(), || {}, clock.after(Duration::ZERO));
        assert_eq!((kind(ended), clock.passed()), (Some(ErrorKind::TimedOut), WITHIN));
    }

    #[test]
    fn the_reap_and_the_empty_tree_share_one_deadline() {
        let clock = Ticks::new();
        let ended = settle(&clock, clock.now() + WITHIN, Ok(()), clock.after(Duration::from_secs(3)), || {}, never());
        assert_eq!((kind(ended), clock.passed()), (Some(ErrorKind::TimedOut), WITHIN));
    }

    #[test]
    fn a_failed_signal_is_returned_once_the_leader_is_reaped() {
        let clock = Ticks::new();
        let asked = Cell::new(0);
        let stopped = Err(Error::from(ErrorKind::PermissionDenied));
        let ended = settle(
            &clock,
            clock.now() + WITHIN,
            stopped,
            clock.after(Duration::from_secs(1)),
            || {},
            || {
                asked.set(asked.get() + 1);
                Ok(true)
            },
        );
        assert_eq!(
            (kind(ended), asked.get(), clock.passed()),
            (Some(ErrorKind::PermissionDenied), 0, Duration::from_secs(1))
        );
    }

    #[test]
    fn a_reaped_leader_and_an_empty_tree_end_as_soon_as_both_hold() {
        let clock = Ticks::new();
        let ended = settle(
            &clock,
            clock.now() + WITHIN,
            Ok(()),
            clock.after(Duration::from_secs(1)),
            || {},
            clock.after(Duration::from_secs(2)),
        );
        assert_eq!((kind(ended), clock.passed()), (None, Duration::from_secs(2)));
    }
}
