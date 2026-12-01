from pathlib import Path
import json,hashlib,shutil
root=Path(__file__).resolve().parents[1]
upstream=root/"seccomp_profile.upstream.json"
if not upstream.exists():
    shutil.copyfile(root/"seccomp_profile.json",upstream)
raw=upstream.read_bytes()
expected="cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849"
assert hashlib.sha256(raw).hexdigest()==expected,"Unexpected upstream seccomp profile"
profile=json.loads(raw)
profile["syscalls"].insert(1,{"comment":"Permit Chromium chroot inside its newly-created user namespace while container capabilities remain fully dropped.","names":["chroot"],"action":"SCMP_ACT_ALLOW","args":[],"includes":{},"excludes":{}})
output=root/"seccomp_profile.json"
output.write_text(json.dumps(profile,indent=2)+"\n",encoding="utf-8",newline="\n")
print(json.dumps({"upstream_sha256":expected,"derived_sha256":hashlib.sha256(output.read_bytes()).hexdigest(),"delta":"one unconditional chroot syscall allow; no container capabilities added"}))
