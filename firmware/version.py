# PlatformIO post-script shared by both firmwares: defines L400_VERSION for src/ only, so the
# USB identity line ("L400-REMOTE <version> <board>") names the build.
#   v* tag build in CI -> the tag without its "v" (e.g. 0.2.0)
#   otherwise          -> `git describe --tags --always --dirty` without the "v"
#   no git             -> "dev"
# Only [A-Za-z0-9._+-] is kept, so the value is one token that is safe in JSON and on a line.
import os
import re
import subprocess

Import("env", "projenv")  # noqa: F821  (SCons builtin)


def _describe(project_dir):
    if os.environ.get("GITHUB_REF_TYPE") == "tag" and os.environ.get("GITHUB_REF_NAME"):
        return os.environ["GITHUB_REF_NAME"]
    try:
        out = subprocess.run(
            ["git", "describe", "--tags", "--always", "--dirty"],
            cwd=project_dir,
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return out.stdout.strip() if out.returncode == 0 else ""


def firmware_version(project_dir):
    raw = _describe(project_dir)
    if raw.startswith("v"):
        raw = raw[1:]
    return re.sub(r"[^A-Za-z0-9._+-]", "", raw)[:31] or "dev"


version = firmware_version(env.subst("$PROJECT_DIR"))  # noqa: F821
projenv.Append(CPPDEFINES=[("L400_VERSION", env.StringifyMacro(version))])  # noqa: F821
print(f"L400 firmware version: {version}")
