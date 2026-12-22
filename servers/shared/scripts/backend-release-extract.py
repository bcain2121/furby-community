#!/usr/bin/python3
"""Extract only the regular files/directories of a checked Git runtime archive."""
import json
import os
import sys
import tarfile

try:
    request = json.loads(sys.stdin.buffer.read(65537))
    allowed = {'src', 'scripts', 'assets', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.backend.json', '.node-version', 'backend-runtime.json'}
    with tarfile.open(request['archive'], mode='r:') as archive:
        members = archive.getmembers()
        if len(members) > 100000:
            raise ValueError()
        total = 0
        seen = set()
        for member in members:
            parts = member.name.rstrip('/').split('/')
            if not parts or parts[0] not in allowed or any(p in ('', '.', '..') or '\x00' in p for p in parts):
                raise ValueError()
            if member.name in seen or not (member.isdir() or member.isfile()):
                raise ValueError()
            seen.add(member.name)
            total += member.size
            if member.size > 64 * 1024 * 1024 or total > 256 * 1024 * 1024:
                raise ValueError()
        for member in members:
            destination = os.path.join(request['target'], *member.name.rstrip('/').split('/'))
            if member.isdir():
                os.mkdir(destination, member.mode & 0o777)
            else:
                descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, member.mode & 0o777)
                try:
                    with archive.extractfile(member) as stream:
                        while True:
                            block = stream.read(1024 * 1024)
                            if not block:
                                break
                            view = memoryview(block)
                            while view:
                                count = os.write(descriptor, view)
                                if count <= 0:
                                    raise ValueError()
                                view = view[count:]
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
                os.utime(destination, (member.mtime, member.mtime), follow_symlinks=False)
    print('{"ok":true}')
except BaseException:
    print('{"ok":false}')
    sys.exit(1)
