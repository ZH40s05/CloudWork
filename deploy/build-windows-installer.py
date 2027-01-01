"""Build a per-user NSIS installer from a checked CloudWork Windows Hub ZIP."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
HOST = ROOT / "apps/windows-server"
MANAGER = ROOT / "deploy/windows-server.ps1"
ICON = ROOT / "clients/windows/CloudWork.ico"
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
NAME = f"CloudWork-Server-{VERSION}-win-x64"


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


def check_archive(archive):
    expected = archive.with_suffix(".zip.sha256").read_text(encoding="ascii").split()
    checksum = digest(archive)
    if expected != [checksum, NAME + ".zip"] or archive.name != NAME + ".zip":
        raise ValueError("Windows Hub archive or SHA-256 mismatch")
    prefix = "cloudwork-server/"
    with ZipFile(archive) as src:
        seen = set()
        for f in src.infolist():
            parts = f.filename.split("/")
            if (not f.filename.startswith(prefix) or any(x in ("", ".", "..") or x.endswith((" ", ".")) for x in parts)
                    or any(c in f.filename for c in ":\\\0") or f.filename.casefold() in seen
                    or (f.external_attr >> 16) & 0o170000 == 0o120000):
                raise ValueError("Unsafe ZIP entry: " + f.filename)
            seen.add(f.filename.casefold())
        if src.testzip() is not None:
            raise ValueError("Damaged ZIP archive")
        metadata = json.loads(src.read(prefix + "package.json"))
        component = prefix + "windows-usb/"
        if any(name.startswith(component) for name in seen) or "usbMaintenanceSha256" in metadata:
            pin = metadata.pop("usbMaintenanceSha256", None)
            service = "CloudWorkUsbHelper.exe"
            manifest = json.loads(src.read(component + "CloudWorkUsbHelper.manifest.json"))
            if (manifest.get("schema") != 1 or manifest["helper"] != {"file": service, "sha256": pin}
                    or hashlib.sha256(src.read(component + service)).hexdigest() != pin):
                raise ValueError("USB service mismatch")
            drivers = component + "usbip/Drivers/"
            required = {"VBoxUSB.inf", "VBoxUSB.cat", "VBoxUSB.sys", "VBoxUSBMon.sys",
                        "usbip2_ude.inf", "usbip2_ude.cat", "usbip2_ude.sys"}
            if (set(manifest["drivers"]) != required or
                    {name for name in seen if name.startswith(component + "usbip/")} !=
                    {(drivers + file).casefold() for file in required}):
                raise ValueError("Unexpected USB drivers")
            for file, expected_hash in manifest["drivers"].items():
                if hashlib.sha256(src.read(drivers + file)).hexdigest() != expected_hash:
                    raise ValueError("USB driver mismatch: " + file)
        if metadata != dict(name="cloudwork-server", type="module", target="win-x64", version=VERSION):
            raise ValueError("Wrong package type, channel or version")
        for path in ("CloudWorkServer.exe", "node.exe", "data/app.so", "server/hub.mjs", "flutter_windows.dll",
                     "WebView2Loader.dll", "Microsoft.Web.WebView2.Core.dll", "windows-server.ps1"):
            if not src.getinfo(prefix + path).file_size:
                raise ValueError("Missing runtime: " + path)
        # The original 0.5.16 ZIP predates the library-only entry guard.
        original = src.read(prefix + "windows-server.ps1").decode("utf-8-sig").splitlines()
        local = MANAGER.read_text(encoding="utf-8-sig").splitlines()
        guard = local.index("if ($MyInvocation.InvocationName -eq '.') { return }")
        if original not in (local, local[:guard - 1] + local[guard + 1:]):
            raise ValueError("Manager differs from the checked runtime")
    return checksum


def build(archive, output, *, helper=HOST / "setup.ps1", test=False):
    if not re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+", VERSION):
        raise ValueError("Expected a stable release version")
    checksum = check_archive(archive)
    from windows_ui import check
    check(HOST / "build/desktop.inputs.json", {name: HOST / name for name in (
        "ServerApp.cs", "../../packages/windows-usb/Receiver.cs", "PrepareUpgrade.cs", "build/PrepareUpgrade.exe", "desktop.js",
        "build.ps1", "../../clients/windows/CloudWork.ico", "build/CloudWorkServer.exe")})
    handoff = HOST / "build/PrepareUpgrade.exe"
    sidecar = output.with_suffix(".exe.sha256")
    if output.exists() or sidecar.exists():
        raise FileExistsError(output)
    for script in (helper, MANAGER):
        if not script.read_bytes().startswith(bytes.fromhex("efbbbf")):
            raise ValueError("Windows PowerShell 5.1 needs a BOM: " + str(script))
    output.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        exe = Path(tmp).resolve() / "CloudWorkServerInstaller.exe"
        defines = dict(ARCHIVE=archive.resolve(), APPICON=ICON, MANAGER=MANAGER, HELPER=helper.resolve(),
                       HANDOFF=handoff, HANDOFF_SHA256=digest(handoff),
                       OUTPUT=exe, VERSION=VERSION, SHA256=checksum)
        if test:
            defines["TEST_BUILD"] = 1
        switch = "/" if os.name == "nt" else "-"
        subprocess.run(["makensis", switch + "V2", *[f"{switch}D{k}={v}" for k, v in defines.items()],
                        str(HOST / "setup.nsi")], check=True)
        sha = digest(exe)
        with exe.open("rb") as source, output.open("xb") as dest:
            shutil.copyfileobj(source, dest)
    with sidecar.open("x", encoding="ascii") as stream:
        print(sha, output.name, sep="  ", file=stream)
    print(output.name, sha)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip", type=Path, nargs="?", default=ROOT / "dist" / (NAME + ".zip"))
    options = parser.parse_args()
    build(options.zip, ROOT / "dist" / (NAME + "-Setup.exe"))
