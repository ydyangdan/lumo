"""Store a CI app-specific password through notarytool's non-echoing prompt."""

import errno
import os
import pty
import re
import select
import signal
import sys
import termios
import time


def store(keychain, team):
    password = os.environ.pop("LUMO_NOTARY_APP_PASSWORD", "")
    apple_id = os.environ.pop("LUMO_NOTARY_APPLE_ID", "")
    if not re.fullmatch(r"[a-z]{4}(?:-[a-z]{4}){3}", password) or not apple_id:
        return False

    child, fd = pty.fork()
    if not child:
        attributes = termios.tcgetattr(0)
        attributes[3] &= ~termios.ECHO
        termios.tcsetattr(0, termios.TCSANOW, attributes)
        os.execve(
            "/usr/bin/xcrun",
            ["xcrun", "notarytool", "store-credentials", "lumo-ci-notary",
             "--keychain", keychain, "--apple-id", apple_id, "--team-id", team],
            os.environ,
        )

    deadline = time.monotonic() + 45
    response = b""
    sent = False
    reaped = False
    try:
        while time.monotonic() < deadline:
            if not select.select([fd], [], [], 0.5)[0]:
                continue
            try:
                chunk = os.read(fd, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                chunk = b""
            if not chunk:
                _, status = os.waitpid(child, 0)
                reaped = True
                return sent and os.waitstatus_to_exitcode(status) == 0
            if not sent:
                response = (response + chunk)[-4096:]
                if re.search(rb"password[^\r\n]{0,100}:\s*$", response, re.IGNORECASE):
                    os.write(fd, password.encode("ascii") + b"\n")
                    sent = True
        return False
    finally:
        os.close(fd)
        if not reaped:
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(child, 0)


# No child output is printed. notarytool may include the Apple account in its output.
sys.exit(0 if store(*sys.argv[1:]) else 1)
