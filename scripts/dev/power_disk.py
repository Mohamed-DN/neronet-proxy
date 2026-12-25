"""A disk that forgets what was not synced, like a real one when the power goes: an ext4 image on a loop device, shut down
with EXT4_IOC_SHUTDOWN and mounted again. Needs root."""
import fcntl
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys

SHUTDOWN, WITHOUT_JOURNAL = 0x8004587D, 2


def cut(mount, names=True):
    """With `names` the last names are on the disk and the contents are not: the case that leaves empty files. ext4 writes
    every few seconds what its journal holds, but the data of a file up to half a minute later."""
    fd = os.open(mount, os.O_RDONLY)
    try:
        if names:
            other = os.open(f'{mount}/.cut', os.O_WRONLY | os.O_CREAT)
            os.write(other, b'x')
            os.fsync(other)
            os.close(other)
        fcntl.ioctl(fd, SHUTDOWN, struct.pack('I', WITHOUT_JOURNAL))
    finally:
        os.close(fd)


class Disk:
    def __init__(self, folder, megabytes):
        self.image, self.path = Path(folder) / 'disk.img', Path(folder) / 'disk'
        self.path.mkdir()
        with self.image.open('wb') as image:
            image.truncate(megabytes << 20)
        subprocess.run(['mkfs.ext4', '-q', '-F', '-m', '0', self.image], check=True)
        self._mount()

    def _mount(self):
        # Without its guess of which renames need their data, which other file systems do not make.
        subprocess.run(['mount', '-o', 'loop,noauto_da_alloc', self.image, self.path], check=True)

    def cut(self, names=True):
        cut(self.path, names)

    def back(self):
        """The machine starts again. Whoever had files open must be gone."""
        subprocess.run(['umount', self.path], check=True)
        self._mount()

    def remove(self):
        subprocess.run(['umount', self.path], check=False)
        self.image.unlink()


if __name__ == '__main__':  # from the stand-ins of test-power-cut-scripts.py: cut, and end the script that called
    cut(sys.argv[1], sys.argv[2] == 'names')
    os.killpg(os.getsid(0), signal.SIGKILL)  # `timeout` puts what it runs in a group of its own
    os.killpg(0, signal.SIGKILL)
