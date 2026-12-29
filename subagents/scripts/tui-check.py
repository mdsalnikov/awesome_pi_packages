#!/usr/bin/env python3
"""
TUI check with the real pi and the real model (it costs a few thousand tokens).

Starts pi in a pseudo-terminal with only this extension, asks the agent to use a subagent, and
checks that the dock under the prompt lists it, that ↓ focuses it and enter opens its panel, that
/agents opens the panel too, that a message
sent with ctrl+shift+m while the subagent runs cuts the wait short (the agent answers, the subagent
goes on in the background), and that the result reaches the main agent. A pseudo-terminal answers
no keyboard protocol, so ctrl+shift+a cannot be reported: the check uses the command, and sends
ctrl+shift+m as the Kitty sequence such a terminal reports, which pi parses either way.

    python3 scripts/tui-check.py
"""
import os, pty, re, select, sys, time, signal, fcntl, termios, struct

PKG = "/Users/salnikov/Workspace/extentions_pi/subagents"
cmd = ["/opt/homebrew/bin/pi", "-ne", "-e", PKG, "--thinking", "off"]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(PKG)
    os.environ["TERM"] = "xterm-256color"
    os.execvp(cmd[0], cmd)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 130, 0, 0))
buf = b""
def pump(seconds):
    global buf
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data: break
            buf += data
def text():
    t = buf.decode("utf-8", "replace")
    t = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", t)
    t = re.sub(r"\x1b\][^\x07]*\x07", "", t)
    t = re.sub(r"\x1b[()][A-Z0-9]", "", t)
    return t
def wait_for(marker, timeout, start=0):
    end = time.time() + timeout
    while time.time() < end:
        pump(0.3)
        i = text().find(marker, start)
        if i >= 0: return i
    return -1
def wait_any(markers, timeout, start=0):
    """First marker to appear after `start` within `timeout`; None if none does."""
    end = time.time() + timeout
    while time.time() < end:
        pump(0.3)
        t = text()
        for mk in markers:
            if t.find(mk, start) >= 0: return mk
    return None
def send(s): os.write(fd, s.encode())

results = []
def check(name, ok, detail=""):
    results.append(ok); print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"\n      {detail}"))

pump(6)
send("Use the subagent tool with agent scout to list the files in this directory, read each one and say in a line what it does. Then tell me the result in one line.\r")
i = wait_for("↓ agents · ctrl+shift+m send now", 40)
check("the dock under the prompt lists the subagent while it runs", i >= 0 and "● scout-1" in text()[-2500:], text()[-1500:])
if i < 0:
    print(text()[-3000:]); os.kill(pid, signal.SIGKILL); sys.exit(1)

# The dock: ↓ from the prompt focuses the first run, enter opens its panel.
before = len(text())
send("\x1b[B")  # ↓
d = wait_for("↑↓ move · enter open · esc prompt", 5, before)
check("↓ from the prompt focuses the first subagent in the dock", d >= 0 and "▸" in text()[before:before+1500], text()[before:before+1500])
send("\r")  # enter: open the focused run
k0 = wait_for("Task:", 6, before)
seg0 = text()[k0-300:k0+1200] if k0 >= 0 else ""
check("enter opens the panel on that run", k0 >= 0 and "(scout)" in seg0, seg0)
send("\x1b"); time.sleep(0.5); pump(0.5)   # back to the list
send("\x1b"); time.sleep(0.5); pump(0.5)   # close
for how, seq in [("/agents", "/agents\r")]:
    before = len(text())
    send(seq)
    j = wait_for("esc close", 4, before)
    if j >= 0: break
t = text()
seg = t[before:before+2500]
check(f"{how} opens the panel with Running and Available", j >= 0 and "Running" in seg and "scout-1" in seg, seg)
send("\r")  # enter: open the run
k = wait_for("Task:", 5, j)
seg = text()[k-400:k+1500] if k >= 0 else ""
check("enter opens the transcript of the run", k >= 0 and ("(scout)" in seg), seg)
send("\x1b")  # back to the list
time.sleep(0.5); pump(0.5)   # two escapes in one write read as alt+escape; keep them apart
send("\x1b")  # close
time.sleep(0.5); pump(0.5)

# Send now: a message typed while the subagent runs, sent with ctrl+n, reaches the agent at once.
before = len(text())
send("Quick: reply with the single word PINEAPPLE, then carry on." + "\x1b[109;6u")  # ctrl+shift+m as the Kitty protocol reports it
i = wait_for("Interrupted: the user sent a message right away", 45, before)
check("ctrl+shift+m cuts the wait short: the tool row reports the interruption", i >= 0, text()[before:before+3000])
w = wait_for("ctrl+shift+m send now", 5, before)  # the widget is still up: the run did not stop
check("the subagent keeps running in the background", w >= 0, text()[before:before+2000])
start = before if i < 0 else i
# After answering, the agent either waits again or ends its turn and is woken by the result; both are fine.
loop = wait_any(["subagent_wait scout-1", "Background subagents finished"], 60, start)  # the tool row, not the note's words
after = text()[start:]
check("the agent gets the message and answers it (the echoed message and the reply both on screen)", loop is not None and after.count("PINEAPPLE") >= 2, after[-2500:])
check("the loop continues: the agent waits again, or the finished result wakes it", loop is not None, after[-2500:])
fin = wait_any(["scout-1 · done", "scout-1 (scout) — completed"], 90, start)
check("the run completes and the result reaches the main agent", fin is not None, text()[-2000:])
send("\x1b")  # in case something is still open
time.sleep(0.3)
send("\x04")  # ctrl+d to exit when the editor is empty
time.sleep(0.5)
send("\x03")
try:
    os.kill(pid, signal.SIGKILL)
except Exception: pass
open("/tmp/tui-check.log", "w").write(text())  # the whole capture, for looking into a failure
print("\nAll TUI checks passed." if all(results) else "\nTUI check(s) failed.")
