"""Records every CAN frame to a file on disk (the Pi's SD card), for as long as you like, also without a browser open.

Files are candump logs (`candump -l` of can-utils), one line per frame, with the direction as can-utils writes it
with `-x`:  (1700000000.123456) can0 18FEF1F0#0102030405060708 R
canplayer, python-can, SavvyCAN and the page Variabelen open them. `asc_lines` converts one to Vector ASC
(CANalyzer, CANoe, and most other analysis tools).

A recording that grows past `max_bytes` continues in a next file (`…_2.log`), and it stops by itself when the disk
has less than `min_free` bytes left.
"""
import os
import re
import shutil
import time

NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+\.log$")


class Recorder:
    def __init__(self, folder, iface="can0", max_bytes=100 * 1024 * 1024, min_free=200 * 1024 * 1024):
        self.folder = folder
        self.iface = iface if re.fullmatch(r"[A-Za-z0-9_]{1,15}", iface or "") else "can0"
        self.max_bytes = max_bytes
        self.min_free = min_free
        self.fh = None
        self.name = None       # the current file
        self.base = None       # name of the recording without the part number
        self.part = 0
        self.started = None    # wall time of start
        self.frames = 0        # frames in this recording (all parts)
        self.size = 0          # bytes in the current file
        self.lines = []
        self.stopped_reason = ""

    @property
    def active(self):
        return self.fh is not None

    # ------------------------------------------------------------ start / stop
    def start(self):
        if self.active:
            return self.name
        os.makedirs(self.folder, exist_ok=True)
        self.base = time.strftime("canlog_%Y%m%d_%H%M%S")
        while os.path.exists(os.path.join(self.folder, self.base + ".log")):  # two starts in one second
            self.base += "x"
        self.part = 1
        self.started = time.time()
        self.frames = 0
        self.lines = []
        self.stopped_reason = ""
        self._open()
        return self.name

    def _open(self):
        self.name = self.base + (f"_{self.part}" if self.part > 1 else "") + ".log"
        self.fh = open(os.path.join(self.folder, self.name), "w", encoding="ascii", newline="\n")
        self.size = 0

    def stop(self, reason=""):
        if not self.active:
            return
        self.flush()
        try:
            self.fh.close()
        finally:
            self.fh = None
            self.stopped_reason = reason

    # ------------------------------------------------------------ frames
    def write(self, direction, can_id, data, t, ext=True):
        """A bus raw listener: (direction 'rx'/'tx', id, data, timestamp, extended)."""
        if self.fh is None:
            return
        cid = f"{can_id:08X}" if ext else f"{can_id:03X}"
        self.lines.append(f"({t:.6f}) {self.iface} {cid}#{data.hex().upper()} {'T' if direction == 'tx' else 'R'}\n")
        self.frames += 1

    def flush(self):
        """Writes the buffered lines (the app calls this a few times per second). Returns a reason if it stopped."""
        if self.fh is None or not self.lines:
            return None
        text = "".join(self.lines)
        self.lines = []
        try:
            if shutil.disk_usage(self.folder).free < self.min_free + len(text):
                self.fh.flush()
                self.fh.close()
                self.fh = None
                self.stopped_reason = "schijf bijna vol"
                return self.stopped_reason
            self.fh.write(text)
            self.fh.flush()
        except OSError as e:
            self.fh = None
            self.stopped_reason = f"schrijffout: {e}"
            return self.stopped_reason
        self.size += len(text)
        if self.size >= self.max_bytes:
            self.fh.close()
            self.part += 1
            self._open()
        return None

    # ------------------------------------------------------------ files
    def path(self, name):
        """The full path of a recording, or None for a name that is not one (no paths from outside)."""
        if not NAME_RE.match(name or ""):
            return None
        p = os.path.join(self.folder, name)
        return p if os.path.isfile(p) else None

    def files(self, limit=50):
        try:
            names = [n for n in os.listdir(self.folder) if NAME_RE.match(n)]
        except FileNotFoundError:
            return []
        out = []
        for n in names:
            try:
                st = os.stat(os.path.join(self.folder, n))
            except OSError:
                continue
            out.append({"name": n, "size": st.st_size + (len("".join(self.lines)) if n == self.name else 0),
                        "time": round(st.st_mtime), "active": self.active and n == self.name})
        out.sort(key=lambda f: f["name"], reverse=True)
        return out[:limit]

    def delete(self, name):
        p = self.path(name)
        if p is None or (self.active and name == self.name):
            return False
        os.remove(p)
        return True

    def state(self):
        return {"active": self.active, "name": self.name if self.active else None, "part": self.part,
                "started": self.started if self.active else None,
                "duration": round(time.time() - self.started) if self.active else 0,
                "frames": self.frames, "stopped": self.stopped_reason, "files": self.files()}


# ---------------------------------------------------------------- conversion
LINE_RE = re.compile(r"^\s*\((\d+(?:\.\d+)?)\)\s+\S+\s+([0-9A-Fa-f]{1,8})#(R|[0-9A-Fa-f]*)(?:\s+([RT]))?")


def asc_lines(src):
    """A candump log (an iterable of lines) as Vector ASC text, line by line (a big file never sits in memory whole)."""
    t0 = None
    for line in src:
        m = LINE_RE.match(line)
        if not m:
            continue
        t = float(m.group(1))
        if t0 is None:
            t0 = t
            stamp = time.localtime(t)
            ms = int((t % 1) * 1000)
            date = time.strftime("%a %b %d %I:%M:%S", stamp) + f".{ms:03d} " + time.strftime("%p %Y", stamp).lower()
            yield f"date {date}\n"
            yield "base hex  timestamps absolute\n"
            yield "internal events logged\n"
            yield "// version 9.0.0\n"
            yield f"Begin Triggerblock {date}\n"
            yield "   0.000000 Start of measurement\n"
        cid, payload, d = m.group(2), m.group(3), m.group(4)
        ext = len(cid) > 3
        ident = f"{int(cid, 16):X}" + ("x" if ext else "")
        rel = t - t0
        if payload == "R":
            body = "r"
        else:
            data = bytes.fromhex(payload)
            body = f"d {len(data)}" + "".join(f" {b:02X}" for b in data)
        yield f"{rel:11.6f} 1  {ident:<15} {'Tx' if d == 'T' else 'Rx'}   {body}\n"
    if t0 is not None:
        yield "End TriggerBlock\n"
