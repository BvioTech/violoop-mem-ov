#!/usr/bin/env python3
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree

from common import ENGINE, PYTHON, ROOT, run

if not PYTHON.exists():
    raise SystemExit('Run npm run setup first.')

with TemporaryDirectory() as directory:
    report = Path(directory) / 'engine-tests.xml'
    run(PYTHON, '-m', 'pytest', '-o', 'addopts=', '-o', 'junit_family=xunit1',
        '--junitxml', report, 'tests', cwd=ENGINE)
    expected = {path.relative_to(ENGINE).as_posix()
                for path in (ENGINE / 'tests').rglob('test_*.py')}
    passed = {Path(case.attrib['file']).as_posix()
              for case in ElementTree.parse(report).iter('testcase')
              if case.find('skipped') is None
              and case.find('failure') is None
              and case.find('error') is None}
    missing = sorted(expected - passed)
    if missing:
        raise SystemExit('Engine test files without a passing case:\n' + '\n'.join(missing))

run(PYTHON, ROOT / 'service/test/migration_timing_native.py')
run(PYTHON, '-m', 'pytest', '-o', 'addopts=', 'tests/test_violoop_repository.py',
    'tests/test_bot_removed.py', 'tests/test_service_scope.py', cwd=ROOT)
