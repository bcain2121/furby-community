#!/usr/bin/python3
"""Descriptor-relative file snapshots. No link target is ever read or executed."""
import hashlib
import json
import os
import stat
import sys

LIMIT_FILES = 100000
LIMIT_BYTES = 16 * 1024 * 1024 * 1024
LIMIT_FILE = 4 * 1024 * 1024 * 1024
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW
WRITE = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW


class SnapshotError(Exception):
    pass


def require(value):
    if not value:
        raise SnapshotError()


def identity(info):
    return [str(info.st_dev), str(info.st_ino), str(info.st_mtime_ns), str(info.st_ctime_ns), info.st_mode, info.st_size, info.st_nlink]


def parts(value):
    result = value.split('/')
    require(value and not value.startswith('/') and all(p not in ('', '.', '..') and '\x00' not in p for p in result))
    return result


def parent(root, value):
    names = parts(value)
    handle = os.dup(root)
    try:
        for name in names[:-1]:
            child = os.open(name, DIR, dir_fd=handle)
            os.close(handle)
            handle = child
        return handle, names[-1]
    except BaseException:
        os.close(handle)
        raise


def transfer(source, destination=None):
    digest = hashlib.sha256()
    count = 0
    while True:
        data = os.read(source, 1024 * 1024)
        if not data:
            break
        count += len(data)
        require(count <= LIMIT_FILE)
        digest.update(data)
        if destination is not None:
            view = memoryview(data)
            while view:
                wrote = os.write(destination, view)
                require(wrote > 0)
                view = view[wrote:]
    if destination is not None:
        os.fsync(destination)
    return count, digest.hexdigest()


def inventory(root, exclude, destination=None):
    entries, seen = [], {}
    total = 0
    def walk(handle, prefix, target, depth):
        nonlocal total
        require(depth <= 128)
        before = identity(os.fstat(handle))
        with os.scandir(handle) as scan:
            names = sorted(item.name for item in scan)
        for name in names:
            relative = prefix + name
            if relative in exclude:
                continue
            require(len(entries) < LIMIT_FILES)
            info = os.stat(name, dir_fd=handle, follow_symlinks=False)
            entry = {'path': relative, 'mode': stat.S_IMODE(info.st_mode) & 0o777, 'mtimeNs': str(info.st_mtime_ns), 'identity': identity(info)}
            if stat.S_ISDIR(info.st_mode):
                entry['kind'] = 'directory'
                entries.append(entry)
                child = os.open(name, DIR, dir_fd=handle)
                output = None
                try:
                    require(identity(os.fstat(child)) == identity(info))
                    if target is not None:
                        try:
                            os.mkdir(name, 0o700, dir_fd=target)
                        except FileExistsError:
                            require(relative == '.data')
                        output = os.open(name, DIR, dir_fd=target)
                    walk(child, relative + '/', output, depth + 1)
                finally:
                    os.close(child)
                    if output is not None:
                        os.close(output)
            elif stat.S_ISREG(info.st_mode):
                require(info.st_size <= LIMIT_FILE)
                if relative == '.data/environment-key':
                    require(info.st_size == 32 and info.st_nlink == 1 and info.st_uid == os.getuid() and info.st_mode & 0o077 == 0)
                key = (info.st_dev, info.st_ino)
                if key in seen:
                    entry.update({'kind': 'hardlink', 'linkTo': seen[key]})
                else:
                    seen[key] = relative
                    source = os.open(name, READ, dir_fd=handle)
                    output = None
                    try:
                        require(identity(os.fstat(source)) == identity(info))
                        if target is not None:
                            output = os.open(name, WRITE, 0o600, dir_fd=target)
                        count, digest = transfer(source, output)
                        require(count == info.st_size and identity(os.fstat(source)) == identity(info))
                        entry.update({'kind': 'file', 'bytes': count, 'sha256': digest, 'links': info.st_nlink})
                        total += count
                        require(total <= LIMIT_BYTES)
                    finally:
                        os.close(source)
                        if output is not None:
                            os.close(output)
            elif stat.S_ISLNK(info.st_mode):
                link = os.readlink(name, dir_fd=handle)
                require(len(link) <= 4096)
                entry.update({'kind': 'symlink', 'target': link})
            else:
                raise SnapshotError()
            require(identity(os.stat(name, dir_fd=handle, follow_symlinks=False)) == identity(info))
            if entry['kind'] != 'directory':
                entries.append(entry)
        # Copying into a separate root must not alter this source directory.
        require(identity(os.fstat(handle)) == before)
        if target is not None:
            os.fsync(target)
    walk(root, '', destination, 0)
    return {'entries': sorted(entries, key=lambda entry: entry['path']), 'bytes': total}


def restore(source, target, entries):
    # Node validates the manifest too. Keep path traversal and link parents impossible here.
    directories = sorted((e for e in entries if e['kind'] == 'directory'), key=lambda e: len(parts(e['path'])))
    for entry in directories:
        owner, name = parent(target, entry['path'])
        try:
            try:
                os.mkdir(name, 0o700, dir_fd=owner)
            except FileExistsError:
                require(entry['path'] == '.data')
            handle = os.open(name, DIR, dir_fd=owner)
            os.close(handle)
        finally:
            os.close(owner)
    for entry in (e for e in entries if e['kind'] == 'file'):
        owner, name = parent(source, entry['path'])
        dest, leaf = parent(target, entry['path'])
        original = output = None
        try:
            original = os.open(name, READ, dir_fd=owner)
            require(stat.S_ISREG(os.fstat(original).st_mode))
            output = os.open(leaf, WRITE, 0o600, dir_fd=dest)
            count, digest = transfer(original, output)
            require(count == entry['bytes'] and digest == entry['sha256'])
            os.fchmod(output, entry['mode'])
            os.utime(output, ns=(int(entry['mtimeNs']), int(entry['mtimeNs'])))
            os.fsync(output)
        finally:
            if original is not None:
                os.close(original)
            if output is not None:
                os.close(output)
            os.close(owner)
            os.close(dest)
    for entry in (e for e in entries if e['kind'] in ('symlink', 'hardlink')):
        owner, name = parent(target, entry['path'])
        try:
            if entry['kind'] == 'symlink':
                os.symlink(entry['target'], name, dir_fd=owner)
            else:
                original, leaf = parent(target, entry['linkTo'])
                try:
                    require(stat.S_ISREG(os.stat(leaf, dir_fd=original, follow_symlinks=False).st_mode))
                    os.link(leaf, name, src_dir_fd=original, dst_dir_fd=owner, follow_symlinks=False)
                finally:
                    os.close(original)
            os.fsync(owner)
        finally:
            os.close(owner)
    for entry in reversed(directories):
        owner, name = parent(target, entry['path'])
        try:
            handle = os.open(name, DIR, dir_fd=owner)
            try:
                os.fchmod(handle, entry['mode'])
                os.utime(handle, ns=(int(entry['mtimeNs']), int(entry['mtimeNs'])))
                os.fsync(handle)
            finally:
                os.close(handle)
        finally:
            os.close(owner)
    os.fsync(target)


def main():
    raw = sys.stdin.buffer.read(65537)
    require(len(raw) <= 65536)
    request = json.loads(raw)
    source = os.open(request['source'], DIR)
    target = None
    try:
        if request.get('target'):
            target = os.open(request['target'], DIR)
        if request['operation'] == 'restore':
            with open(request['manifest'], 'r', encoding='utf-8') as stream:
                manifest = json.load(stream)
            restore(source, target, manifest['entries'])
            result = {'restored': True}
        else:
            require(request['operation'] == 'inventory')
            result = inventory(source, set(request.get('exclude', [])), target)
        output = os.open(request['output'], WRITE, 0o600)
        try:
            data = json.dumps(result, ensure_ascii=True, sort_keys=True).encode('utf-8')
            view = memoryview(data)
            while view:
                count = os.write(output, view)
                require(count > 0)
                view = view[count:]
            os.fsync(output)
        finally:
            os.close(output)
        print('{"ok":true}')
    finally:
        os.close(source)
        if target is not None:
            os.close(target)


try:
    main()
except BaseException:
    # Paths, configuration values and file contents never enter command output.
    print('{"error":"snapshot-files-failed"}')
    sys.exit(1)
