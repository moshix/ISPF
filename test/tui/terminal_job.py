"""Runs a program in a pseudo terminal, as a job of a small shell-like parent.

Usage: terminal_job.py JSON, with {"command": [...], "env": {...}, "steps": [[name, value], ...]}
Prints JSON: the status after each "status" step, all output, and whether the
terminal modes at the end are those from the start (null after "close").
"""
import fcntl, json, os, pty, select, signal, struct, sys, termios, time

job = json.loads(sys.argv[1])
master, slave = pty.openpty()


def resize(rows, cols):
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


resize(24, 80)
# PENDIN is a state of the driver, not a mode.
modes = lambda: [m & ~0x20000000 if i == 3 else m for i, m in enumerate(termios.tcgetattr(slave)[:4])]
before = modes()
report, reporter = os.pipe()
parent = os.fork()
if parent == 0:
    # The job's parent survives the hangup, so that it can still report how the job ended.
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.close(master)
    os.close(report)
    child = os.fork()
    if child == 0:
        os.setpgid(0, 0)
        os.tcsetpgrp(slave, os.getpid())
        signal.signal(signal.SIGTTOU, signal.SIG_DFL)
        signal.signal(signal.SIGHUP, signal.SIG_DFL)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        os.close(slave)
        os.close(reporter)
        os.execvpe(job['command'][0], job['command'], {**os.environ, **job['env']})
    os.close(slave)
    os.close(1)
    os.write(reporter, b'%d\n' % child)
    while True:
        _, status = os.waitpid(child, os.WUNTRACED)
        stopped = os.WIFSTOPPED(status)
        os.write(reporter, b'stopped\n' if stopped else b'exit %d\n' % os.waitstatus_to_exitcode(status))
        if not stopped:
            # The terminal closes with its session leader, and the modes are still to be checked.
            time.sleep(60)
            os._exit(0)

os.close(reporter)
lines = os.fdopen(report, 'rb', buffering=0)
pid = int(lines.readline())
output = b''
statuses = []
closed = False


def read(seconds, until=None):
    """Collects output for some time, or until the function `until` returns true."""
    global output
    end = time.time() + seconds
    while time.time() < end:
        if closed:
            time.sleep(0.05)
        elif select.select([master], [], [], 0.05)[0]:
            output += os.read(master, 65536)
        if until is not None and until():
            return True
    return False


try:
    for name, value in job['steps']:
        if name == 'wait':
            read(value)
        elif name == 'expect':
            start = len(output)
            if not read(10, lambda: value.encode() in output[start:]):
                raise SystemExit(f'not found: {value!r} in {output[start:]!r}')
        elif name == 'send':
            os.write(master, value.encode())
        elif name == 'resize':
            resize(*value)
        elif name == 'signal':
            os.kill(pid, getattr(signal, value))
        elif name == 'close':
            os.close(master)
            os.close(slave)
            closed = True
        elif name == 'status':
            ready = lambda: bool(select.select([lines], [], [], 0)[0])
            statuses.append(lines.readline().decode().strip() if read(value, ready) else 'running')
            if not closed:
                read(0.1)
    print(json.dumps({'statuses': statuses, 'output': output.decode('utf8', 'replace'),
                      'restored': None if closed else modes() == before}))
finally:
    for process in (pid, parent):
        try:
            os.kill(process, signal.SIGKILL)
        except ProcessLookupError:
            pass
