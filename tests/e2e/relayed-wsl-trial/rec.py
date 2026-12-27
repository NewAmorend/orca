#!/usr/bin/env python3
# rec <name>: every byte that reaches this terminal goes to ~/rec/<name>.log, synced, so a killed VM keeps it.
import os, sys, tty, termios, signal, time
name = sys.argv[1]; d = os.path.expanduser('~/rec'); f = lambda x: os.path.join(d, name + '.' + x)
old = termios.tcgetattr(0); tty.setraw(0, termios.TCSANOW)  # not the default, which throws away keys already waiting
log = os.open(f('log'), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
at = open(f('at'), 'a')
def end(*_):
    termios.tcsetattr(0, termios.TCSADRAIN, old); os.write(1, b'\r\nREC DONE\r\n'); os._exit(0)
signal.signal(signal.SIGTERM, end)
open(f('pid'), 'w').write(str(os.getpid())); os.write(1, ('REC %s READY\r\n' % name).encode())
while True:
    b = os.read(0, 4096)
    if not b: end()
    os.write(log, b); os.fsync(log); at.write('%.3f %r\n' % (time.time(), b)); at.flush(); os.write(1, b)
