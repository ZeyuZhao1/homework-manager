"""Check the actual app inside a macOS DMG without touching the user's profile."""

import os
import re
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time


def verify_startup(executable, profile, version, expected_version):
    data = profile / 'Library/Application Support/app.homeworkbook.local'
    data.mkdir(parents=True)
    database = data / 'homework.db'
    if version is not None:
        with sqlite3.connect(database) as conn:
            conn.execute(f'PRAGMA user_version={version}')
            conn.execute("CREATE TABLE semesters (id TEXT PRIMARY KEY, name TEXT NOT NULL, source_root TEXT NOT NULL DEFAULT '')")
            conn.execute("INSERT INTO semesters (id,name) VALUES ('smoke-test','Sample Semester')")
    before = database.read_bytes() if version == 99 else None
    with (profile / 'launch.log').open('w+b') as log:
        app = subprocess.Popen([executable], env={**os.environ, 'HOME': str(profile)}, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 20
            if version != 99:
                while time.monotonic() < deadline and app.poll() is None:
                    if database.exists():
                        with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True) as conn:
                            # The current-version fixture already has the target version before launch.
                            initialized = conn.execute("SELECT 1 FROM sqlite_master WHERE name='assignments_in_trash'").fetchone()
                            if initialized and conn.execute('PRAGMA user_version').fetchone()[0] == expected_version:
                                assert conn.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
                                assert 'trashed_at' in {row[1] for row in conn.execute('PRAGMA table_info(assignments)')}
                                if version is not None:
                                    assert conn.execute("SELECT name FROM semesters WHERE id='smoke-test'").fetchone() == ('Sample Semester',)
                                break
                    time.sleep(.15)
                else:
                    raise RuntimeError(f'database did not initialize from schema {version}')
            time.sleep(4)
            if app.poll() is not None:
                log.seek(0)
                raise RuntimeError(f'app exited for schema {version}: {log.read(2000).decode(errors="replace")}')
            if before is not None:
                assert database.read_bytes() == before, 'future database was modified'
            print(f'macOS app stays running with schema {version if version is not None else "new"}')
        finally:
            if app.poll() is None:
                app.terminate()
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app.kill()
                    app.wait()


def main():
    dmg = Path(sys.argv[1]).resolve(strict=True)
    migration = Path(__file__).resolve().parents[1] / "src-tauri/src/assignment_workflow.rs"
    expected_version = int(re.search(r"const SCHEMA_VERSION: i64 = (\d+);", migration.read_text()).group(1))
    with tempfile.TemporaryDirectory(prefix='homework-macos-smoke-') as temp:
        root = Path(temp)
        mount = root / 'image'
        mount.mkdir()
        subprocess.run(['hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, dmg], check=True)
        try:
            app = mount / '作业簿.app'
            executable = app / 'Contents/MacOS/homework-manager'
            subprocess.run(['codesign', '--verify', '--deep', '--strict', app], check=True)
            print('App bundle signature verified', flush=True)
            for version in (None, 8, 9, 10, expected_version, 99):
                verify_startup(executable, root / f'schema-{version}', version, expected_version)
        finally:
            subprocess.run(['hdiutil', 'detach', mount], check=True)


if __name__ == '__main__':
    main()
