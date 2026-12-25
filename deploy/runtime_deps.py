"""Install locked runtime dependencies in a fresh release staging directory."""
from pathlib import Path
import subprocess


def install_runtime(stage: Path):
    subprocess.run(['npm', 'ci', '--omit=dev', '--ignore-scripts', '--no-bin-links',
                    '--no-audit', '--no-fund'], cwd=stage, check=True)
    # ssh2 ships a test suite with sample private keys. Leave the library and
    # its license intact; move only the fixtures outside the temporary payload.
    tests = stage / 'node_modules' / 'ssh2' / 'test'
    if tests.exists():
        if tests.resolve() != stage.resolve() / 'node_modules' / 'ssh2' / 'test':
            raise ValueError('Unexpected link in ssh2 test path')
        tests.rename(stage.parent / 'ssh2-tests')
