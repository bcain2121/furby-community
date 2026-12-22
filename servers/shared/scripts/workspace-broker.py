#!/usr/bin/env python3
"""Typed workspace broker. No model code, environment credentials or arbitrary OS paths.

Every descent uses an anchored directory descriptor and O_NOFOLLOW. This is the
implementation of scoped operations, not a sandbox for Python/shell programs.
"""
import contextlib
import base64
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import unicodedata
import uuid

MAX_BYTES = 131072
MAX_WORKSPACE_BYTES = 64 * 1024 * 1024
MAX_FILES = 1000
MAX_DIRECTORIES = 128
UUID = re.compile(r"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
PARENT_PID = os.getppid()
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class Rejected(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message


def parts(value):
    if value == ".":
        return []
    values = value.split("/")
    if (unicodedata.normalize("NFC", value) != value or len(value.encode("utf-8")) > 1024 or len(values) > 32
            or "\\" in value or any(ord(c) < 32 or ord(c) == 127 for c in value)
            or any(not v or v in (".", "..") or v.startswith(".furby-") or len(v.encode("utf-8")) > 255 for v in values)):
        raise Rejected("invalid_path", "Use a normalized relative workspace path")
    return values


@contextlib.contextmanager
def descend(start, components, create=False):
    descriptor = os.dup(start)
    try:
        for component in components:
            if create:
                try:
                    os.mkdir(component, 0o700, dir_fd=descriptor)
                except FileExistsError:
                    pass
            following = os.open(component, DIR_FLAGS, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = following
        yield descriptor
    finally:
        os.close(descriptor)


def read_file(parent, name, limit):
    descriptor = os.open(name, FILE_FLAGS, dir_fd=parent)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise Rejected("unsafe_file", "Only regular files with one link are supported")
        if before.st_size > limit:
            raise Rejected("file_too_large", "File exceeds this access limit")
        chunks, size = [], 0
        while True:
            block = os.read(descriptor, min(16384, limit + 1 - size))
            if not block:
                break
            chunks.append(block)
            size += len(block)
            if size > limit:
                raise Rejected("file_too_large", "File exceeds this access limit")
        after = os.fstat(descriptor)
        if before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns:
            raise Rejected("file_changed", "File changed while reading; read it again")
        data = b"".join(chunks)
        return data, hashlib.sha256(data).hexdigest()
    finally:
        os.close(descriptor)


def exclusive_file(parent, name, data):
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(descriptor, "wb", closefd=False) as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    finally:
        os.close(descriptor)


def workspace_usage(root):
    files, directories, size = 0, 0, 0

    def walk(directory, depth):
        nonlocal files, directories, size
        if depth > 32:
            raise Rejected("workspace_limit", "Workspace exceeds the supported directory depth")
        with os.scandir(directory) as entries:
            for entry in entries:
                info = os.stat(entry.name, dir_fd=directory, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    directories += 1
                    if directories > MAX_DIRECTORIES:
                        raise Rejected("workspace_limit", "Workspace directory limit reached")
                    with descend(directory, [entry.name]) as child:
                        walk(child, depth + 1)
                else:
                    files += 1
                    if stat.S_ISREG(info.st_mode):
                        size += info.st_size
                    if files > MAX_FILES or size > MAX_WORKSPACE_BYTES:
                        raise Rejected("workspace_limit", "Workspace storage limit reached")
    walk(root, 0)
    return files, size


def execute(request):
    if set(request) - {"root", "agentId", "path", "operation", "limit", "content", "expectedHash", "operationId", "before", "offset", "taskId"}:
        raise Rejected("invalid_request", "Unexpected broker fields")
    agent, operation = request["agentId"], request["operation"]
    if not UUID.fullmatch(agent) or operation not in ("list", "read", "write", "stat", "artifact-read"):
        raise Rejected("invalid_request", "Unsupported broker operation")
    limit = request["limit"]
    maximum = 8 * 1024 * 1024 if operation == "artifact-read" else MAX_BYTES
    if type(limit) is not int or not 1 <= limit <= maximum:
        raise Rejected("invalid_request", "Invalid byte limit")
    task = request.get("taskId")
    if task is not None and (operation != "artifact-read" or type(task) is not str or not UUID.fullmatch(task)):
        raise Rejected("invalid_request", "Invalid task workspace")
    relative = parts(request["path"])
    root_path = request["root"]
    if not os.path.isabs(root_path) or os.path.normpath(root_path) != root_path:
        raise Rejected("invalid_root", "Invalid configured workspace root")
    # The server supplies a canonical app root; no ancestor can be replaced with a symlink.
    slash = os.open("/", DIR_FLAGS)
    with contextlib.ExitStack() as stack:
        stack.callback(os.close, slash)
        app = stack.enter_context(descend(slash, root_path.strip("/").split("/")))
        workspace = stack.enter_context(descend(app, ["workspaces", agent], create=True))
        if task is not None:
            workspace = stack.enter_context(descend(workspace, [task]))
        if operation == "list":
            directory = stack.enter_context(descend(workspace, relative))
            after = request.get("before", "")
            if type(after) is not str or "/" in after or "\\" in after:
                raise Rejected("invalid_cursor", "Invalid directory cursor")
            # Avoid materializing an unbounded directory; retain the smallest next 101 names.
            import heapq
            with os.scandir(directory) as stream:
                names = heapq.nsmallest(101, (entry.name for entry in stream if entry.name > after and not entry.name.startswith(".furby-")))
            entries = []
            for name in names[:100]:
                try:
                    parts(name)
                    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                except (FileNotFoundError, Rejected):
                    continue
                kind = "directory" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 else "blocked"
                entries.append({"name": name, "kind": kind, "bytes": info.st_size if kind == "file" else None})
            return {"entries": entries, "nextBefore": names[99] if len(names) > 100 else None}
        if not relative:
            raise Rejected("invalid_path", "Choose a file inside this workspace")
        parent = stack.enter_context(descend(workspace, relative[:-1]))
        name = relative[-1]
        if operation in ("read", "stat", "artifact-read"):
            data, digest = read_file(parent, name, limit)
            if operation == "artifact-read":
                return {"hash": digest, "bytes": len(data), "base64": base64.b64encode(data).decode("ascii")}
            if operation == "stat":
                return {"hash": digest, "bytes": len(data)}
            try:
                text = data.decode("utf-8", errors="strict")
            except UnicodeDecodeError:
                raise Rejected("unsupported_text", "This operation supports UTF-8 text files")
            offset = request.get("offset", 0)
            if type(offset) is not int or offset < 0 or offset > len(text):
                raise Rejected("invalid_cursor", "Invalid text offset")
            page = text[offset:offset + 32000]
            return {"hash": digest, "bytes": len(data), "text": page, "nextOffset": offset + len(page) if offset + len(page) < len(text) else None}
        operation_id = request.get("operationId", "")
        if not UUID.fullmatch(operation_id) or "expectedHash" not in request or type(request.get("content")) is not str:
            raise Rejected("invalid_request", "Writes require an operation ID, content and expected hash")
        expected = request["expectedHash"]
        if expected is not None and (type(expected) is not str or not re.fullmatch(r"[a-f0-9]{64}", expected)):
            raise Rejected("invalid_request", "Invalid expected hash")
        data = request["content"].encode("utf-8")
        if len(data) > limit:
            raise Rejected("file_too_large", "Write exceeds this access limit")
        private = stack.enter_context(descend(app, [".data", "workspace-broker"], create=True))
        receipts = stack.enter_context(descend(private, ["receipts"], create=True))
        locks = stack.enter_context(descend(private, ["locks"], create=True))
        # Serialize broker writes per resource, including quota checks and compare-and-replace.
        lock_name = hashlib.sha256(agent.encode()).hexdigest()
        lock = os.open(lock_name, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600, dir_fd=locks)
        stack.callback(os.close, lock)
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            receipt, _ = read_file(receipts, operation_id, MAX_BYTES)
            saved = json.loads(receipt)
            if saved["contentHash"] != hashlib.sha256(data).hexdigest() or saved["path"] != request["path"] or saved["agentId"] != agent:
                raise Rejected("operation_conflict", "Operation ID was already used with different content")
            return saved["result"]
        except FileNotFoundError:
            pass
        try:
            old_data, current = read_file(parent, name, limit)
        except FileNotFoundError:
            old_data = b""
            current = None
        if expected != current:
            raise Rejected("file_changed", "File changed; read the current version before writing")
        file_count, stored_bytes = workspace_usage(workspace)
        if file_count + (1 if current is None else 0) > MAX_FILES or stored_bytes - len(old_data) + len(data) > MAX_WORKSPACE_BYTES:
            raise Rejected("workspace_limit", "Workspace storage limit reached")
        temporary = ".furby-stage-" + str(uuid.uuid4())
        committed = False
        try:
            exclusive_file(parent, temporary, data)
            if PARENT_PID <= 1 or os.getppid() != PARENT_PID:
                raise Rejected("interrupted", "The supervising worker stopped before file commit")
            if expected is None:
                os.link(temporary, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
                committed = True
                os.unlink(temporary, dir_fd=parent)
            else:
                os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
                committed = True
            os.fsync(parent)
            result = {"operationId": operation_id, "hash": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
            receipt = {"agentId": agent, "path": request["path"], "contentHash": result["hash"], "result": result}
            exclusive_file(receipts, operation_id, json.dumps(receipt).encode("utf-8"))
            os.fsync(receipts)
            return result
        except Exception:
            if committed:
                raise Rejected("uncertain", "The file may have changed; reconcile this operation before retrying")
            raise
        finally:
            try:
                os.unlink(temporary, dir_fd=parent)
            except OSError:
                pass


try:
    raw = sys.stdin.buffer.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024:
        raise Rejected("invalid_request", "Broker request exceeds its limit")
    result = execute(json.loads(raw))
    print(json.dumps({"ok": True, "result": result}, ensure_ascii=True))
except Rejected as error:
    print(json.dumps({"ok": False, "code": error.code, "error": error.message}))
except FileNotFoundError:
    print(json.dumps({"ok": False, "code": "not_found", "error": "Workspace file or folder is unavailable"}))
except FileExistsError:
    print(json.dumps({"ok": False, "code": "file_changed", "error": "The destination already exists"}))
except (OSError, ValueError, TypeError, KeyError, UnicodeError):
    print(json.dumps({"ok": False, "code": "unsafe_file", "error": "The broker could not safely open this workspace path"}))
