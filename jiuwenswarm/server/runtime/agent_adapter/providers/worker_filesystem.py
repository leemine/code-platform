"""Apply a Linux Landlock allowlist before exec of a managed, session-owned Code CLI."""
import ctypes
import os
from pathlib import Path
import platform
import sys


def restrict(project, runtime, executable):
    if sys.platform != "linux" or platform.machine() not in {"x86_64", "aarch64"}:
        raise RuntimeError("Managed Worker filesystem isolation requires a supported Linux kernel")
    libc = ctypes.CDLL(None, use_errno=True)

    def call(number, *args):
        result = libc.syscall(number, *args)
        if result < 0:
            raise OSError(ctypes.get_errno(), "Worker filesystem policy could not be enforced")
        return result

    if call(444, 0, 0, 1) < 3:
        raise RuntimeError("Managed Worker requires Landlock ABI 3 or later")
    # ABI 3 rights through TRUNCATE. Later optional rights are outside this filesystem contract.
    all_rights = (1 << 15) - 1
    read = (1 << 0) | (1 << 2) | (1 << 3)
    read_file = 1 << 2
    write_file = 1 << 1
    rules = ctypes.c_uint64(all_rights)
    fd = call(444, ctypes.byref(rules), ctypes.sizeof(rules), 0)

    def grant(path, rights):
        handle = os.open(path, os.O_PATH | os.O_CLOEXEC)
        try:
            class PathBeneath(ctypes.Structure):
                _pack_ = 1
                _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]
            rule = PathBeneath(rights, handle)
            call(445, fd, 1, ctypes.byref(rule), 0)
        finally:
            os.close(handle)

    try:
        private = [Path(p).resolve(strict=True) for p in (project, runtime)]
        if any(not p.is_dir() for p in private) or any(p.is_relative_to(q) for p,q in
                ((private[0],private[1]),(private[1],private[0]))):
            raise ValueError("Worker project and runtime must be separate directories")
        for name in ("/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ssl/certs"):
            path = Path(name)
            if path.is_dir():
                base = path.resolve()
                if any(p.is_relative_to(base) or base.is_relative_to(p) for p in private):
                    raise ValueError("Worker workspace overlaps a system directory")
                grant(base, read)
        for name in ("/etc/ld.so.cache", "/etc/nsswitch.conf", "/etc/passwd", "/etc/group",
                     "/etc/hosts", "/etc/resolv.conf", "/dev/urandom", "/dev/random", "/proc/self/maps",
                     "/proc/sys/vm/overcommit_memory", "/proc/sys/vm/mmap_min_addr",
                     "/sys/kernel/mm/transparent_hugepage/enabled", "/sys/devices/system/cpu/online"):
            if Path(name).is_file() or Path(name).is_char_device():
                grant(name, read_file)
        grant("/dev/null", read_file | write_file)
        grant(Path(executable).resolve(strict=True), read_file | 1)
        for path in private:
            grant(path, all_rights)
        if libc.prctl(38, 1, 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), "Cannot set no_new_privs")
        call(446, fd, 0)
    finally:
        os.close(fd)


if __name__ == "__main__":
    project, runtime, executable, *args = sys.argv[1:]
    restrict(project, runtime, executable)
    os.execv(executable, [executable, *args])
