# R34-02 driver appended to the production LINUX_SUBREAPER_PY core (everything before the
# Linux-only prctl/setpgid main). It exercises the real receipt/signal functions with a separate
# FD 6 pipe and FD 7 file (or a pipe for fsync failure), and with real OS signal delivery.
import sys

mode = sys.argv[1]


def liveness(pid):
    try:
        p, _status = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        return "reaped"
    return "alive" if p == 0 else "exited"


class DelegatingOs(object):
    """Proxy that injects a syscall-boundary fault while delegating everything else."""

    def __init__(self, real, max_write=None, zero_after=None, fail_fsync=False):
        self.real = real
        self.max_write = max_write
        self.zero_after = zero_after
        self.fail_fsync = fail_fsync
        self.writes = 0

    def __getattr__(self, name):
        return getattr(self.real, name)

    def write(self, fd, data):
        self.writes += 1
        if self.zero_after is not None and self.writes > self.zero_after:
            return 0
        n = len(data) if self.max_write is None else min(self.max_write, len(data))
        if n <= 0:
            return 0
        self.real.write(fd, data[:n])
        return n

    def fsync(self, fd):
        if self.fail_fsync:
            raise OSError(errno.EINVAL, "injected fsync failure")
        self.real.fsync(fd)


if mode in ("shortwrite", "zerowrite", "fsyncfail"):
    reap_token = "r34token"
    real_os = os
    if mode == "shortwrite":
        os = DelegatingOs(real_os, max_write=4)
    elif mode == "zerowrite":
        os = DelegatingOs(real_os, zero_after=0)
    else:
        os = DelegatingOs(real_os, fail_fsync=True)
    ok, err = write_durable_reap_receipt()
    os = real_os
    sys.stdout.write("RESULT %s %s\n" % ("True" if ok else "False", err))
    sys.stdout.flush()
    sys.exit(0 if ok else 1)

if mode in ("finishok", "finishfail"):
    reap_token = "r34token"
    child = None
    worker_pgid = None
    child_reaped = True

    def _fake_reap_all():
        return ("confirmed_empty", None)

    reap_all = _fake_reap_all
    finish_with_reap(0)
    sys.exit(2)

if mode == "signal":
    import signal
    import tempfile

    PROC_ROOT = tempfile.mkdtemp(prefix="cimedic-r34-proc-")
    worker_start = ""
    child_reaped = False
    worker_pgid = None
    stop_requested = False
    stop_signum = 0
    reap_token = "r34token"

    pid = os.fork()
    if pid == 0:
        try:
            os.close(6)
        except OSError:
            pass
        time.sleep(30)
        os._exit(0)

    class RealChild(object):
        def __init__(self, child_pid):
            self.pid = child_pid

        def poll(self):
            try:
                p, status = os.waitpid(self.pid, os.WNOHANG)
            except ChildProcessError:
                return 0
            if p == 0:
                return None
            return os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)

        def kill(self):
            try:
                os.kill(self.pid, signal.SIGKILL)
            except OSError:
                pass

    child = RealChild(pid)
    worker_pgid = pid
    signal.signal(signal.SIGTERM, on_sig)
    os.kill(os.getpid(), signal.SIGTERM)
    time.sleep(0.25)
    handler_state = liveness(pid)
    sys.stdout.write("SIGNAL HANDLER %s\n" % handler_state)
    sys.stdout.flush()
    if handler_state != "alive":
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        os._exit(1)
    reap_st, reap_err = reap_all()
    after_reap = liveness(pid)
    sys.stdout.write("SIGNAL REAP %s %s\n" % (reap_st, after_reap))
    sys.stdout.flush()
    if reap_st != "confirmed_empty" or after_reap != "reaped":
        os._exit(1)
    ok, err = write_durable_reap_receipt()
    if not ok:
        emit_status("REAP_UNCONFIRMED:" + str(err))
        os._exit(1)
    emit_status("REAP_CONFIRMED:" + reap_token)
    for cfd in (6, 7):
        try:
            os.close(cfd)
        except OSError:
            pass
    sys.exit(0)

sys.stdout.write("UNKNOWN MODE\n")
sys.exit(2)
